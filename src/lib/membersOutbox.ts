// HITO 35: outbox de escrituras de colaboradores (offline-first).
//
// Hasta el HITO 30 la plantilla de `event_members` se podía LEER sin conexión,
// pero cualquier cambio (rol o baja) exigía red: el panel deshabilitaba los
// botones. Eso rompe la promesa offline-first: un organizador sin cobertura no
// podía degradar el acceso de alguien.
//
// Este módulo añade una cola de salida persistente para las escrituras que
// operan sobre un colaborador YA existente (cambio de rol y baja/abandono). El
// alta de un colaborador sigue exigiendo conexión: el `user_id` es un UUID de
// Supabase Auth y la FK solo la valida el servidor, así que encolarla generaría
// cuarentena inútil por errores de tipeo.
//
// Reglas:
// - Una sola entrada por (eventId, userId): la última intención manda. Cambiar
//   de rol dos veces deja el último rol; una baja posterior al cambio de rol
//   deja solo la baja; un cambio de rol posterior a una baja la convierte en
//   alta con ese rol (no se puede fijar rol a quien ya no está).
// - El drenaje respeta el orden. Un fallo reintentable (red, auth, 5xx) DETIENE
//   el drenaje y conserva el resto para el próximo intento; un fallo permanente
//   (403/RLS, esquema, constraint) pasa a cuarentena y se sigue con el
//   siguiente, para no bloquear la cola por un registro imposible.
// - Es lógica pura (cliente inyectado) salvo el envoltorio de AsyncStorage, para
//   poder testearla en CI sin red ni Supabase.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { fieldEncryptionEnabled } from '../db/fieldCrypto';
import { isSealedPayload, openPayload, sealPayload } from '../sync/queueCrypto';
import { classifySyncError, type SyncErrorKind, type SyncFailure } from '../sync/syncErrors';
import { isMemberRole, type MemberRole } from './team';
import { withLocalStorageMutation } from '../db/localMaintenance';

export type MemberOpKind = 'upsert' | 'role' | 'remove';

export interface MemberOp {
  eventId: string;
  userId: string;
  kind: MemberOpKind;
  /** Requerido para `upsert` y `role`; ausente en `remove`. */
  role?: MemberRole;
  /** Momento de encolado (epoch ms); desempata y ordena. */
  queuedAt: number;
  /**
   * HITO 36: motivo por el que la operación fue a cuarentena. Solo lo escribe el
   * drenaje al descartarla de la cola activa; una intención nueva del usuario no
   * lo lleva, así que reintentar y volver a fallar lo recalcula.
   */
  reason?: SyncErrorKind;
}

const REASON_KINDS: readonly SyncErrorKind[] = [
  'offline',
  'auth',
  'forbidden',
  'schema',
  'conflict',
  'server',
  'unknown',
];

function isReasonKind(value: unknown): value is SyncErrorKind {
  return typeof value === 'string' && (REASON_KINDS as readonly string[]).includes(value);
}

const SNAPSHOT_VERSION = 1;
export const MEMBERS_OUTBOX_KEY = '@eventops/members-outbox';
export const MEMBERS_OUTBOX_DEAD_KEY = '@eventops/members-outbox-dead';
/** Tope de la cola activa: evita crecimiento sin límite si algo no drena. */
export const MEMBERS_OUTBOX_MAX = 200;
/** Tope de la cuarentena, para no acumular basura indefinidamente. */
export const MEMBERS_OUTBOX_DEAD_MAX = 100;

export function memberOpKey(op: { eventId: string; userId: string }): string {
  return `${String(op.eventId).trim()}:${String(op.userId).trim()}`;
}

function isKind(value: unknown): value is MemberOpKind {
  return value === 'upsert' || value === 'role' || value === 'remove';
}

/**
 * Normaliza una operación. Devuelve `null` si no es utilizable: ids vacíos,
 * `kind` desconocido, o rol ausente/inválido donde se exige. `remove` descarta
 * el rol. `queuedAt` inválido se completa con `now`.
 */
export function normalizeMemberOp(input: unknown, now: number = Date.now()): MemberOp | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;
  const eventId = typeof raw.eventId === 'string' ? raw.eventId.trim() : '';
  const userId = typeof raw.userId === 'string' ? raw.userId.trim() : '';
  if (!eventId || !userId) return null;
  if (!isKind(raw.kind)) return null;

  const queuedAt =
    typeof raw.queuedAt === 'number' && Number.isFinite(raw.queuedAt) ? raw.queuedAt : now;
  // El motivo es opcional: una intención nueva no lo trae y una fila vieja
  // tampoco. Un valor desconocido se descarta en vez de invalidar la operación.
  const reason = isReasonKind(raw.reason) ? raw.reason : undefined;

  if (raw.kind === 'remove') {
    return reason
      ? { eventId, userId, kind: 'remove', queuedAt, reason }
      : { eventId, userId, kind: 'remove', queuedAt };
  }
  if (!isMemberRole(raw.role)) return null;
  return reason
    ? { eventId, userId, kind: raw.kind, role: raw.role, queuedAt, reason }
    : { eventId, userId, kind: raw.kind, role: raw.role, queuedAt };
}

/** Combina la intención nueva con la que ya estaba en cola para la misma fila. */
function coalesce(existing: MemberOp, incoming: MemberOp): MemberOp {
  // `base` omite `reason` a propósito: una intención nueva del usuario todavía no
  // falló, así que heredar el motivo de cuarentena de la anterior mentiría.
  const base = { eventId: incoming.eventId, userId: incoming.userId, queuedAt: incoming.queuedAt };

  if (incoming.kind === 'remove') {
    return { ...base, kind: 'remove' };
  }
  if (incoming.kind === 'upsert') {
    return { ...base, kind: 'upsert', role: incoming.role };
  }
  // incoming.kind === 'role'
  if (existing.kind === 'remove') {
    // Baja seguida de un cambio de rol: gana la baja. Nunca resucitamos a quien
    // ya se quitó (un rol posterior suele ser una intención vieja o fuera de
    // orden), y así no encolamos un alta que podría chocar con la FK de auth.
    return { ...base, kind: 'remove' };
  }
  // Existente `upsert` o `role`: se conserva el tipo y se toma el rol más nuevo.
  return { ...base, kind: existing.kind, role: incoming.role };
}

/**
 * Encola una operación aplicando dedupe por fila. Si la operación no es válida
 * se ignora y la cola queda igual. La cola activa se recorta a
 * `MEMBERS_OUTBOX_MAX` descartando las entradas más antiguas.
 */
export function enqueueMemberOp(
  ops: readonly MemberOp[],
  incoming: MemberOp,
  now: number = Date.now(),
): MemberOp[] {
  const op = normalizeMemberOp(incoming, now);
  if (!op) return [...ops];

  const key = memberOpKey(op);
  const index = ops.findIndex((o) => memberOpKey(o) === key);
  if (index === -1) {
    const next = [...ops, op];
    return next.length > MEMBERS_OUTBOX_MAX ? next.slice(next.length - MEMBERS_OUTBOX_MAX) : next;
  }
  const next = [...ops];
  next[index] = coalesce(ops[index], op);
  return next;
}

export function serializeMemberOps(ops: readonly MemberOp[], now: number = Date.now()): string {
  const clean = ops
    .map((op) => normalizeMemberOp(op, now))
    .filter((op): op is MemberOp => op !== null);
  return JSON.stringify({ v: SNAPSHOT_VERSION, ops: clean });
}

/**
 * Parsea la cola persistida. JSON corrupto, versión distinta o `ops` no-array
 * devuelven `[]`; las filas individuales inválidas se descartan sin invalidar
 * el resto (una fila rota no debe borrar toda la cola pendiente).
 */
export function parseMemberOps(raw: string | null | undefined, now: number = Date.now()): MemberOp[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!data || typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;
  if (obj.v !== SNAPSHOT_VERSION || !Array.isArray(obj.ops)) return [];
  const out: MemberOp[] = [];
  for (const row of obj.ops) {
    const op = normalizeMemberOp(row, now);
    if (op) out.push(op);
  }
  return out;
}

export interface MemberWriteClient {
  upsert(eventId: string, userId: string, role: MemberRole): Promise<void>;
  setRole(eventId: string, userId: string, role: MemberRole): Promise<void>;
  remove(eventId: string, userId: string): Promise<void>;
}

export interface MemberOpFailure {
  op: MemberOp;
  failure: SyncFailure;
}

export interface MemberFlushSummary {
  applied: number;
  /** Operaciones que siguen pendientes (la fallida reintentable y las de atrás). */
  remaining: MemberOp[];
  /** Operaciones movidas a cuarentena por un fallo permanente. */
  dead: MemberOp[];
  failures: MemberOpFailure[];
  /** true si el drenaje se detuvo por un fallo reintentable. */
  stopped: boolean;
}

async function applyMemberOp(client: MemberWriteClient, op: MemberOp): Promise<void> {
  switch (op.kind) {
    case 'upsert':
      return client.upsert(op.eventId, op.userId, op.role as MemberRole);
    case 'role':
      return client.setRole(op.eventId, op.userId, op.role as MemberRole);
    case 'remove':
      return client.remove(op.eventId, op.userId);
  }
}

/**
 * Drena la cola en orden contra el cliente inyectado. Ver reglas de módulo:
 * reintentable detiene y conserva; permanente va a cuarentena y sigue.
 */
export async function flushMemberOps(
  ops: readonly MemberOp[],
  client: MemberWriteClient,
): Promise<MemberFlushSummary> {
  let applied = 0;
  const failures: MemberOpFailure[] = [];
  const dead: MemberOp[] = [];
  let stopped = false;
  let index = 0;

  for (; index < ops.length; index++) {
    const op = ops[index];
    try {
      await applyMemberOp(client, op);
      applied++;
    } catch (error) {
      const failure = classifySyncError(error);
      failures.push({ op, failure });
      if (failure.retriable) {
        stopped = true;
        break;
      }
      // HITO 36: la cuarentena guarda el motivo real (RLS, esquema, constraint)
      // para que la UI pueda explicarlo en vez de mostrar un genérico.
      dead.push({ ...op, reason: failure.kind });
    }
  }

  const remaining = stopped ? ops.slice(index) : [];
  return { applied, remaining: [...remaining], dead, failures, stopped };
}

// --- Persistencia cifrada (AsyncStorage) -----------------------------------

const MEMBERS_OUTBOX_TABLE = 'event_members';

export type MemberOutboxBucket = 'active' | 'dead';
export type MemberOutboxStorageState = 'empty' | 'plain' | 'encrypted' | 'locked' | 'corrupt';
export type MemberOutboxUnavailableCode =
  | 'NO_KEY'
  | 'MALFORMED'
  | 'AUTH'
  | 'BAD_KEY'
  | 'CORRUPT'
  | 'STORAGE_READ'
  | 'STORAGE_WRITE';

export interface MemberOutboxBucketStatus {
  state: MemberOutboxStorageState;
  count: number | null;
  errorCode?: MemberOutboxUnavailableCode;
}

export interface MemberOutboxStatus {
  active: MemberOutboxBucketStatus;
  dead: MemberOutboxBucketStatus;
  encryptionEnabled: boolean;
}

export class MemberOutboxUnavailableError extends Error {
  readonly bucket: MemberOutboxBucket;
  readonly code: MemberOutboxUnavailableCode;

  constructor(bucket: MemberOutboxBucket, code: MemberOutboxUnavailableCode) {
    const label = bucket === 'active' ? 'La cola de cambios' : 'La cuarentena de colaboradores';
    const detail =
      code === 'NO_KEY'
        ? 'falta la clave de cifrado original del dispositivo'
        : code === 'AUTH' || code === 'BAD_KEY'
          ? 'la clave disponible no puede abrir el contenido guardado'
          : code === 'STORAGE_READ'
            ? 'no se pudo leer el almacenamiento local'
            : code === 'STORAGE_WRITE'
              ? 'no se pudo guardar el almacenamiento local'
              : 'el contenido local está dañado o no tiene un formato válido';
    super(label + ' está bloqueada: ' + detail + '. No se modificó ni se eliminó el contenido guardado.');
    this.name = 'MemberOutboxUnavailableError';
    this.bucket = bucket;
    this.code = code;
  }
}

interface MemberOutboxBucketRead {
  ops: MemberOp[] | null;
  status: Omit<MemberOutboxBucketStatus, 'count'>;
}

function isMemberOpsSnapshot(value: unknown): value is { v: number; ops: unknown[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const snapshot = value as Record<string, unknown>;
  if (snapshot.v !== SNAPSHOT_VERSION || !Array.isArray(snapshot.ops)) return false;
  // No se debe filtrar una fila inválida y después reescribir el resto: eso
  // convertiría un dato dañado en una pérdida silenciosa de intención.
  return snapshot.ops.every((row) => normalizeMemberOp(row) !== null);
}

async function readBucket(key: string, now: number = Date.now()): Promise<MemberOutboxBucketRead> {
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(key);
  } catch {
    return { ops: null, status: { state: 'corrupt', errorCode: 'STORAGE_READ' } };
  }

  if (raw === null || raw === '') {
    return { ops: [], status: { state: 'empty' } };
  }

  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return { ops: null, status: { state: 'corrupt', errorCode: 'CORRUPT' } };
  }

  const encrypted = isSealedPayload(stored);
  const opened = openPayload(MEMBERS_OUTBOX_TABLE, stored);
  if (opened.locked) {
    return {
      ops: null,
      status: { state: 'locked', errorCode: opened.error?.code ?? 'NO_KEY' },
    };
  }

  if (!isMemberOpsSnapshot(opened.payload)) {
    return { ops: null, status: { state: 'corrupt', errorCode: 'CORRUPT' } };
  }

  const ops = parseMemberOps(JSON.stringify(opened.payload), now);
  return { ops, status: { state: encrypted ? 'encrypted' : 'plain' } };
}

function unavailable(bucket: MemberOutboxBucket, read: MemberOutboxBucketRead): MemberOutboxUnavailableError {
  return new MemberOutboxUnavailableError(bucket, read.status.errorCode ?? 'CORRUPT');
}

function readableOps(bucket: MemberOutboxBucket, read: MemberOutboxBucketRead): MemberOp[] {
  if (read.ops === null) throw unavailable(bucket, read);
  return read.ops;
}

async function writeRaw(key: string, value: string): Promise<boolean> {
  try {
    await AsyncStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

async function saveBucketUnlocked(
  key: string,
  bucket: MemberOutboxBucket,
  ops: readonly MemberOp[],
  now: number,
): Promise<boolean> {
  // La escritura nunca reemplaza una cola que no pueda abrirse primero.
  const current = await readBucket(key, now);
  readableOps(bucket, current);

  const snapshot = JSON.parse(serializeMemberOps(ops, now)) as { v: number; ops: MemberOp[] };
  const stored = sealPayload(MEMBERS_OUTBOX_TABLE, snapshot);
  const ok = await writeRaw(key, JSON.stringify(stored));
  if (!ok) throw new MemberOutboxUnavailableError(bucket, 'STORAGE_WRITE');
  return true;
}

async function saveBucket(
  key: string,
  bucket: MemberOutboxBucket,
  ops: readonly MemberOp[],
  now: number,
): Promise<boolean> {
  return withLocalStorageMutation(() => saveBucketUnlocked(key, bucket, ops, now));
}

/** Estado seguro de ambas colas; null significa que el conteo es desconocido. */
export async function getMemberOutboxStatus(eventId?: string): Promise<MemberOutboxStatus> {
  const [active, dead] = await Promise.all([
    readBucket(MEMBERS_OUTBOX_KEY),
    readBucket(MEMBERS_OUTBOX_DEAD_KEY),
  ]);

  const count = (read: MemberOutboxBucketRead): number | null => {
    if (read.ops === null) return null;
    if (eventId === undefined) return read.ops.length;
    const id = eventId.trim();
    return read.ops.filter((op) => op.eventId === id).length;
  };

  return {
    active: { ...active.status, count: count(active) },
    dead: { ...dead.status, count: count(dead) },
    encryptionEnabled: fieldEncryptionEnabled(),
  };
}

/** No inicia escrituras remotas si cualquiera de las colas no puede leerse. */
export async function assertMemberOutboxReadable(): Promise<void> {
  const [active, dead] = await Promise.all([
    readBucket(MEMBERS_OUTBOX_KEY),
    readBucket(MEMBERS_OUTBOX_DEAD_KEY),
  ]);
  readableOps('active', active);
  readableOps('dead', dead);
}

export async function loadMemberOps(now: number = Date.now()): Promise<MemberOp[]> {
  return readableOps('active', await readBucket(MEMBERS_OUTBOX_KEY, now));
}

export async function saveMemberOps(ops: readonly MemberOp[], now: number = Date.now()): Promise<boolean> {
  return saveBucket(MEMBERS_OUTBOX_KEY, 'active', ops, now);
}

export async function loadDeadMemberOps(now: number = Date.now()): Promise<MemberOp[]> {
  return readableOps('dead', await readBucket(MEMBERS_OUTBOX_DEAD_KEY, now));
}

export async function saveDeadMemberOps(ops: readonly MemberOp[], now: number = Date.now()): Promise<boolean> {
  const trimmed = ops.length > MEMBERS_OUTBOX_DEAD_MAX ? ops.slice(ops.length - MEMBERS_OUTBOX_DEAD_MAX) : ops;
  return saveBucket(MEMBERS_OUTBOX_DEAD_KEY, 'dead', trimmed, now);
}

/** Encola y verifica que el cambio quede persistido antes de informar éxito. */
export async function enqueueMemberOpPersistent(
  op: MemberOp,
  now: number = Date.now(),
): Promise<number> {
  return withLocalStorageMutation(async () => {
    const ops = await loadMemberOps(now);
    const next = enqueueMemberOp(ops, op, now);
    await saveBucketUnlocked(MEMBERS_OUTBOX_KEY, 'active', next, now);
    return next.length;
  });
}

export async function pendingMemberOps(eventId?: string): Promise<MemberOp[]> {
  const ops = await loadMemberOps();
  if (eventId === undefined) return ops;
  const id = eventId.trim();
  return ops.filter((op) => op.eventId === id);
}

export async function pendingMemberOpsCount(eventId?: string): Promise<number> {
  return (await pendingMemberOps(eventId)).length;
}

/** Solo elimina una cola activa que primero pudo leerse íntegramente. */
export async function clearMemberOps(): Promise<void> {
  await withLocalStorageMutation(async () => {
    await loadMemberOps();
    try {
      await AsyncStorage.removeItem(MEMBERS_OUTBOX_KEY);
    } catch {
      // best-effort
    }
  });
}
