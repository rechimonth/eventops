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
import { classifySyncError, type SyncErrorKind, type SyncFailure } from '../sync/syncErrors';
import { isMemberRole, type MemberRole } from './team';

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

// --- Persistencia (AsyncStorage) -------------------------------------------

async function readRaw(key: string): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(key);
  } catch {
    return null;
  }
}

async function writeRaw(key: string, value: string): Promise<boolean> {
  try {
    await AsyncStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export async function loadMemberOps(now: number = Date.now()): Promise<MemberOp[]> {
  return parseMemberOps(await readRaw(MEMBERS_OUTBOX_KEY), now);
}

export async function saveMemberOps(ops: readonly MemberOp[], now: number = Date.now()): Promise<boolean> {
  return writeRaw(MEMBERS_OUTBOX_KEY, serializeMemberOps(ops, now));
}

export async function loadDeadMemberOps(now: number = Date.now()): Promise<MemberOp[]> {
  return parseMemberOps(await readRaw(MEMBERS_OUTBOX_DEAD_KEY), now);
}

export async function saveDeadMemberOps(ops: readonly MemberOp[], now: number = Date.now()): Promise<boolean> {
  const trimmed = ops.length > MEMBERS_OUTBOX_DEAD_MAX ? ops.slice(ops.length - MEMBERS_OUTBOX_DEAD_MAX) : ops;
  return writeRaw(MEMBERS_OUTBOX_DEAD_KEY, serializeMemberOps(trimmed, now));
}

/** Encola en disco y devuelve cuántas operaciones quedan pendientes en total. */
export async function enqueueMemberOpPersistent(
  op: MemberOp,
  now: number = Date.now(),
): Promise<number> {
  const ops = await loadMemberOps(now);
  const next = enqueueMemberOp(ops, op, now);
  await saveMemberOps(next, now);
  return next.length;
}

/** Operaciones pendientes, opcionalmente filtradas por evento (orden de cola). */
export async function pendingMemberOps(eventId?: string): Promise<MemberOp[]> {
  const ops = await loadMemberOps();
  if (eventId === undefined) return ops;
  const id = eventId.trim();
  return ops.filter((op) => op.eventId === id);
}

export async function pendingMemberOpsCount(eventId?: string): Promise<number> {
  return (await pendingMemberOps(eventId)).length;
}

/** Descarta toda la cola pendiente (útil para tests y "reset" explícito). */
export async function clearMemberOps(): Promise<void> {
  try {
    await AsyncStorage.removeItem(MEMBERS_OUTBOX_KEY);
  } catch {
    // best-effort
  }
}
