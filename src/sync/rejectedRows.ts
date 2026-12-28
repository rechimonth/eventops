// HITO 86: una fila veneno ya no bloquea la cola.
//
// Antes, un error de push NO reintentable (RLS 403, constraint 23514/23505,
// columna inexistente) abortaba la fase de push. WatermelonDB solo marca como
// sincronizado cuando `pushChanges` resuelve, así que al lanzar no marcaba nada:
// la misma fila volvía a fallar en cada corrida y **bloqueaba todo el trabajo
// pendiente del dispositivo** (otros invitados, otros eventos, otras tablas),
// sin ninguna salida salvo cerrar sesión y perder los cambios locales.
//
// WatermelonDB ofrece la vía correcta: `pushChanges` puede devolver
// `experimentalRejectedIds` (tabla → ids). Esas filas NO se marcan sincronizadas
// (siguen sucias y el cambio no se pierde) y el resto sí, así que el outbox
// drena aunque haya filas que el servidor rechaza para siempre.
//
// Acá vive lo que hace falta para que ese rechazo sea visible y accionable:
//   * qué fila se rechazó, por qué (causa, código, mensaje) y cuándo,
//   * una huella del payload para no reenviar en cada corrida una fila que no
//     cambió, y para reintentarla sola en cuanto el usuario la corrige,
//   * el resumen acotado que se persiste y se muestra en el semáforo.
//
// Nunca se guardan valores de la fila (solo tabla, id, huella y causa): igual
// que los conflictos de HITO 85, el registro no filtra PII ni campos cifrados.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { classifySyncError } from './syncErrors';

export const REJECTED_KEY = '@eventops/sync-rejected';
/** Tope de filas detalladas que se persisten/muestran; `total` cuenta todas. */
export const MAX_REJECTED_ITEMS = 50;

export interface RejectedRow {
  table: string;
  id: string;
  /** `SyncErrorKind` del error que la rechazó (`forbidden`, `conflict`, ...). */
  kind: string;
  code?: string;
  status?: number;
  message: string;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Huella del payload empujado: si cambia, la fila se reintenta sola. */
  payloadHash: string;
}

export interface RejectedSummary {
  total: number;
  byTable: Record<string, number>;
  items: RejectedRow[];
}

export const EMPTY_REJECTED_SUMMARY: RejectedSummary = { total: 0, byTable: {}, items: [] };

/** Huella de un soft delete: el payload es solo `{ id }`, así que es fija. */
export const DELETED_PAYLOAD_HASH = 'deleted';

export function rowKey(table: string, id: string): string {
  return `${table}:${id}`;
}

function idOf(row: unknown): string {
  if (!row || typeof row !== 'object') return '';
  const id = (row as { id?: unknown }).id;
  if (typeof id === 'string') return id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return '';
}

/** Serializa con claves ordenadas para que la huella no dependa del orden. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

/** FNV-1a de 32 bits: suficiente para detectar "el payload cambió", barato. */
export function payloadHash(payload: unknown): string {
  const text = stableJson(payload);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function buildEntry(
  table: string,
  row: unknown,
  error: unknown,
  now: number,
  firstSeenAt?: number,
): RejectedRow {
  const failure = classifySyncError(error);
  const entry: RejectedRow = {
    table,
    id: idOf(row),
    kind: failure.kind,
    message: failure.message,
    firstSeenAt: firstSeenAt ?? now,
    lastSeenAt: now,
    payloadHash: payloadHash(row),
  };
  if (failure.code) entry.code = failure.code;
  if (failure.status !== undefined) entry.status = failure.status;
  return entry;
}

/**
 * Recoge los rechazos de una corrida de push. `carry()` conserva un rechazo
 * previo de una fila que esta corrida no reenvió (mismo payload), así que no se
 * pierde de vista entre sincronizaciones.
 */
export interface RejectedCollector {
  /** Reutiliza el rechazo previo de una fila omitida por payload sin cambios. */
  carry(entry: RejectedRow): void;
  /** Registra el rechazo de una fila que sí se intentó empujar. */
  reject(table: string, row: unknown, error: unknown, now: number): void;
  /** Ids a devolver como `experimentalRejectedIds` (tabla → ids únicos). */
  rejectedIds(): Record<string, string[]>;
  summary(): RejectedSummary;
}

export function createRejectedCollector(): RejectedCollector {
  const items = new Map<string, RejectedRow>();
  const counted = new Set<string>();
  const ids: Record<string, Set<string>> = {};
  const byTable: Record<string, number> = {};
  let total = 0;

  const register = (entry: RejectedRow) => {
    const key = rowKey(entry.table, entry.id);
    if (!counted.has(key)) {
      counted.add(key);
      total += 1;
      byTable[entry.table] = (byTable[entry.table] ?? 0) + 1;
    }
    if (items.size < MAX_REJECTED_ITEMS || items.has(key)) items.set(key, entry);
    (ids[entry.table] ??= new Set<string>()).add(entry.id);
  };

  return {
    carry(entry) {
      register(entry);
    },
    reject(table, row, error, now) {
      const id = idOf(row);
      if (!id) return;
      const previous = items.get(rowKey(table, id));
      register(buildEntry(table, row, error, now, previous?.firstSeenAt));
    },
    rejectedIds() {
      const out: Record<string, string[]> = {};
      for (const [table, set] of Object.entries(ids)) out[table] = [...set];
      return out;
    },
    summary() {
      return {
        total,
        byTable: { ...byTable },
        items: [...items.values()].map((entry) => ({ ...entry })),
      };
    },
  };
}

/** Cambios locales tal como los entrega WatermelonDB (subconjunto que usamos). */
export interface RejectableChanges {
  [table: string]: { created?: unknown[]; updated?: unknown[]; deleted?: string[] } | undefined;
}

export interface PartitionResult {
  changes: RejectableChanges;
  /** Rechazos previos de filas no reenviadas porque su payload no cambió. */
  carried: RejectedRow[];
}

/**
 * Separa las filas que ya fueron rechazadas con este mismo payload (no se
 * reenvían: el servidor las volvería a rechazar) del resto, que sí se empuja.
 * Si el usuario corrige la fila, la huella cambia y vuelve a intentarse sola.
 */
export function partitionUnchangedRejects(
  changes: RejectableChanges,
  previous: RejectedSummary | null | undefined,
): PartitionResult {
  const known = new Map<string, RejectedRow>();
  for (const entry of normalizeRejectedSummary(previous).items) {
    known.set(rowKey(entry.table, entry.id), entry);
  }

  const carried: RejectedRow[] = [];
  const out: RejectableChanges = {};
  if (known.size === 0) return { changes, carried };

  for (const [table, set] of Object.entries(changes)) {
    if (!set) continue;
    const created: unknown[] = [];
    const updated: unknown[] = [];
    const deleted: string[] = [];

    for (const row of set.created ?? []) {
      const entry = known.get(rowKey(table, idOf(row)));
      if (entry && entry.payloadHash === payloadHash(row)) carried.push(entry);
      else created.push(row);
    }
    for (const row of set.updated ?? []) {
      const entry = known.get(rowKey(table, idOf(row)));
      if (entry && entry.payloadHash === payloadHash(row)) carried.push(entry);
      else updated.push(row);
    }
    for (const id of set.deleted ?? []) {
      const entry = known.get(rowKey(table, id));
      if (entry && entry.payloadHash === DELETED_PAYLOAD_HASH) carried.push(entry);
      else deleted.push(id);
    }

    if (created.length || updated.length || deleted.length) {
      out[table] = { created, updated, deleted };
    }
  }

  return { changes: out, carried };
}

/** Rechazo de un soft delete: el payload no tiene columnas, la huella es fija. */
export function deletedRejectEntry(
  table: string,
  id: string,
  error: unknown,
  now: number,
): RejectedRow {
  const failure = classifySyncError(error);
  const entry: RejectedRow = {
    table,
    id,
    kind: failure.kind,
    message: failure.message,
    firstSeenAt: now,
    lastSeenAt: now,
    payloadHash: DELETED_PAYLOAD_HASH,
  };
  if (failure.code) entry.code = failure.code;
  if (failure.status !== undefined) entry.status = failure.status;
  return entry;
}

function nonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/**
 * Normaliza un resumen leído de disco/JSON. Un valor corrupto se trata como
 * "sin rechazos": el semáforo no debe mostrar cifras inventadas.
 */
export function normalizeRejectedSummary(raw: unknown): RejectedSummary {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_REJECTED_SUMMARY, items: [] };
  const obj = raw as { total?: unknown; byTable?: unknown; items?: unknown };

  const items: RejectedRow[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items.slice(0, MAX_REJECTED_ITEMS)) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.table !== 'string' || e.table === '') continue;
      if (typeof e.id !== 'string' || e.id === '') continue;
      const item: RejectedRow = {
        table: e.table,
        id: e.id,
        kind: typeof e.kind === 'string' ? e.kind : 'unknown',
        message: typeof e.message === 'string' ? e.message : 'Error de sincronización desconocido',
        firstSeenAt: nonNegativeInt(e.firstSeenAt),
        lastSeenAt: nonNegativeInt(e.lastSeenAt),
        payloadHash: typeof e.payloadHash === 'string' ? e.payloadHash : '',
      };
      if (typeof e.code === 'string' && e.code !== '') item.code = e.code;
      if (typeof e.status === 'number' && Number.isFinite(e.status)) item.status = e.status;
      items.push(item);
    }
  }

  // `byTable` cuenta todas las filas rechazadas, no solo las detalladas: así el
  // resumen nunca dice menos de lo que pasó aunque el detalle esté acotado.
  const byTable: Record<string, number> = {};
  if (obj.byTable && typeof obj.byTable === 'object') {
    for (const [table, count] of Object.entries(obj.byTable as Record<string, unknown>)) {
      if (typeof table !== 'string' || table === '') continue;
      const c = nonNegativeInt(count);
      if (c > 0) byTable[table] = c;
    }
  }
  if (Object.keys(byTable).length === 0) {
    for (const item of items) byTable[item.table] = (byTable[item.table] ?? 0) + 1;
  }

  return { total: Math.max(nonNegativeInt(obj.total), items.length), byTable, items };
}

/** Texto corto para el semáforo; cadena vacía si no hay filas rechazadas. */
export function formatRejectedSummary(summary: RejectedSummary | null | undefined): string {
  const s = normalizeRejectedSummary(summary);
  if (s.total <= 0) return '';
  const detail = Object.keys(s.byTable)
    .sort()
    .map((t) => `${t} (${s.byTable[t]})`)
    .join(', ');
  return `${s.total} ${s.total === 1 ? 'cambio rechazado' : 'cambios rechazados'}${detail ? `: ${detail}` : ''}`;
}

/** Lee el último resumen persistido, o `null` si no hay/no se puede leer. */
export async function readRejected(): Promise<RejectedSummary | null> {
  try {
    const raw = await AsyncStorage.getItem(REJECTED_KEY);
    if (raw === null) return null;
    const summary = normalizeRejectedSummary(JSON.parse(raw));
    return summary.total > 0 ? summary : null;
  } catch {
    return null;
  }
}

/**
 * Persiste el resumen de rechazos. Un resumen vacío **borra** la clave: si la
 * fila se corrigió y subió, el aviso desaparece en vez de quedar pegado.
 */
export async function recordRejected(summary: RejectedSummary): Promise<void> {
  const normalized = normalizeRejectedSummary(summary);
  try {
    if (normalized.total <= 0) {
      await AsyncStorage.removeItem(REJECTED_KEY);
      return;
    }
    await AsyncStorage.setItem(REJECTED_KEY, JSON.stringify(normalized));
  } catch {
    // La visibilidad es informativa: un fallo de disco no rompe el sync.
  }
}

/** Olvida los rechazos persistidos: la próxima sync reintenta esas filas. */
export async function clearRejected(): Promise<void> {
  try {
    await AsyncStorage.removeItem(REJECTED_KEY);
  } catch {
    // idem: informativo
  }
}
