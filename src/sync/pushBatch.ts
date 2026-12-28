// HITO 24: push por lote.
//
// Antes `syncEngine.pushChanges` hacía un `upsert` por fila: 1000 altas nuevas
// = 1000 requests. Acá se agrupan en lotes de PUSH_BATCH_SIZE y se hace un solo
// upsert por lote. Un upsert de PostgREST es atómico por request, así que un
// fallo afecta a todo el lote: se encola el lote completo (si es reintentable)
// y se aborta el push, igual que antes pero sin perder filas.
//
// Puro e inyectable (sin red ni React Native) para testearlo en CI.

import { classifySyncError } from './syncErrors';
import { localToRemote, type RawRow, type SyncTable } from './mapping';

// Por debajo del tope de payload de PostgREST/Supabase y alineado con el pull.
export const PUSH_BATCH_SIZE = 500;

export interface PushBatchClient {
  upsert(table: SyncTable, rows: RawRow[]): Promise<{ error: unknown }>;
}

export interface PushBatchOptions {
  now: string;
  writer?: string;
  userId?: string;
  batchSize?: number;
  /** Se invoca solo con errores reintentables, para encolar el lote fallido. */
  onRetriableFailure?: (
    table: SyncTable,
    rows: RawRow[],
    error: unknown,
  ) => Promise<void> | void;
  /** HITO 86: se invoca por cada fila que el servidor rechaza para siempre. */
  onRejected?: (table: SyncTable, row: RawRow, error: unknown) => Promise<void> | void;
}

export interface PushBatchResult {
  pushed: number;
  requests: number;
  /** HITO 86: filas que el servidor rechaza de forma permanente. */
  rejected: number;
}

// HITO 25: los ids viajan en la query string (`id=in.(...)`), no en el cuerpo,
// así que el lote es mucho más chico que el de upsert (500). 100 UUID son
// ~3.7 KB de URL, por debajo del límite de headers de PostgREST.
export const DELETE_BATCH_SIZE = 100;

export interface SoftDeletePatch {
  is_deleted: true;
  updated_at: string;
  last_write_at: string;
}

export interface SoftDeleteClient {
  softDelete(
    table: SyncTable,
    ids: string[],
    patch: SoftDeletePatch,
  ): Promise<{ error: unknown }>;
}

export interface SoftDeleteOptions {
  now: string;
  batchSize?: number;
  /** Se invoca solo con errores reintentables, para encolar el lote fallido. */
  onRetriableFailure?: (
    table: SyncTable,
    ids: string[],
    error: unknown,
  ) => Promise<void> | void;
  /** HITO 86: se invoca por cada id que el servidor rechaza para siempre. */
  onRejected?: (table: SyncTable, id: string, error: unknown) => Promise<void> | void;
}

export interface SoftDeleteResult {
  deleted: number;
  requests: number;
  /** HITO 86: ids que el servidor rechaza de forma permanente. */
  rejected: number;
}

export interface IsolatedFailure<T> {
  item: T;
  error: unknown;
}

export interface IsolateResult<T> {
  accepted: T[];
  rejected: IsolatedFailure<T>[];
}

/**
 * HITO 86: aísla las filas que el servidor rechaza para siempre.
 *
 * Un upsert de PostgREST es atómico por request, así que ante un error no se
 * sabe cuál de las N filas del lote es la culpable. Con un error **no
 * reintentable** se biseca el lote hasta quedarse con la fila exacta, de modo
 * que el resto del lote se guarda y solo la fila veneno queda pendiente.
 *
 * Un error **reintentable** (red, 5xx, FK) se relanza tal cual: ahí sí conviene
 * abortar para que WatermelonDB reintente el cambio completo y la cola de
 * reintentos haga su trabajo.
 *
 * Coste: O(k·log n) requests y solo en la ruta de fallo; el camino feliz sigue
 * siendo un único request por lote.
 */
export async function isolateFailures<T>(
  items: readonly T[],
  attempt: (subset: T[]) => Promise<unknown | null>,
): Promise<IsolateResult<T>> {
  if (items.length === 0) return { accepted: [], rejected: [] };

  const error = await attempt([...items]);
  if (!error) return { accepted: [...items], rejected: [] };

  if (classifySyncError(error).retriable) throw error;
  if (items.length === 1) return { accepted: [], rejected: [{ item: items[0], error }] };

  const mid = Math.ceil(items.length / 2);
  const left = await isolateFailures(items.slice(0, mid), attempt);
  const right = await isolateFailures(items.slice(mid), attempt);
  return {
    accepted: [...left.accepted, ...right.accepted],
    rejected: [...left.rejected, ...right.rejected],
  };
}

/** Quita ids vacíos y duplicados preservando el orden de aparición. */
export function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Aplica soft delete a un conjunto de ids en lotes (`UPDATE ... WHERE id IN`).
 * Sin ids no hay request. Si un lote falla con un error reintentable, se encola
 * completo y se relanza. Si el servidor lo rechaza para siempre (HITO 86), se
 * aísla el id culpable, el resto del lote se aplica y el push continúa: una fila
 * que el servidor nunca aceptará no puede bloquear el resto de la cola.
 */
export async function softDeleteRowsBatched(
  client: SoftDeleteClient,
  table: SyncTable,
  ids: readonly string[],
  options: SoftDeleteOptions,
): Promise<SoftDeleteResult> {
  const batchSize = options.batchSize ?? DELETE_BATCH_SIZE;
  const unique = uniqueIds(ids);
  const patch: SoftDeletePatch = {
    is_deleted: true,
    updated_at: options.now,
    last_write_at: options.now,
  };

  let deleted = 0;
  let rejected = 0;
  let requests = 0;

  for (const batch of chunk(unique, batchSize)) {
    const isolated = await isolateFailures(batch, async (subset) => {
      requests += 1;
      const { error } = await client.softDelete(table, subset, patch);
      if (error && classifySyncError(error).retriable) {
        await options.onRetriableFailure?.(table, subset, error);
      }
      return error ?? null;
    });

    deleted += isolated.accepted.length;
    rejected += isolated.rejected.length;
    for (const failure of isolated.rejected) {
      await options.onRejected?.(table, failure.item, failure.error);
    }
  }

  return { deleted, requests, rejected };
}

/** Parte `items` en trozos de `size` (el último puede ser más corto). */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error(`invalid batch size: ${size}`);
  }
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** Convierte registros locales a filas remotas listas para upsert. */
export function toRemoteRows(
  table: SyncTable,
  rawRows: RawRow[],
  clock: { now: string; writer?: string; userId?: string },
): RawRow[] {
  return rawRows.map((raw) => {
    const row = localToRemote(table, raw, { now: clock.now, writer: clock.writer });
    if (table === 'events' && !row.owner_id && clock.userId) {
      row.owner_id = clock.userId;
    }
    return row;
  });
}

/**
 * Sube filas de una tabla en lotes. Devuelve cuántas filas y cuántos requests se
 * hicieron. Un fallo reintentable se encola y se relanza para que Watermelon
 * reintente el push. Un fallo permanente (HITO 86) se aísla por fila: esa fila
 * queda pendiente y visible, y el resto del lote se guarda.
 */
export async function pushRowsBatched(
  client: PushBatchClient,
  table: SyncTable,
  rawRows: RawRow[],
  options: PushBatchOptions,
): Promise<PushBatchResult> {
  const batchSize = options.batchSize ?? PUSH_BATCH_SIZE;
  const rows = toRemoteRows(table, rawRows, options);

  // HITO 86: el rechazo se informa con la fila LOCAL original, no con la fila
  // convertida. La huella de "payload sin cambios" se calcula luego sobre las
  // filas que entrega WatermelonDB; si acá se informara la fila remota (con
  // `updated_at`/`last_writer` recién sellados) las huellas nunca coincidirían y
  // la fila veneno se reenviaría en cada corrida.
  const originals = new Map<string, RawRow>();
  for (const raw of rawRows) originals.set(String(raw.id), raw);

  let pushed = 0;
  let rejected = 0;
  let requests = 0;

  for (const batch of chunk(rows, batchSize)) {
    const isolated = await isolateFailures(batch, async (subset) => {
      requests += 1;
      const { error } = await client.upsert(table, subset);
      if (error && classifySyncError(error).retriable) {
        await options.onRetriableFailure?.(table, subset, error);
      }
      return error ?? null;
    });

    pushed += isolated.accepted.length;
    rejected += isolated.rejected.length;
    for (const failure of isolated.rejected) {
      const original = originals.get(String(failure.item.id)) ?? failure.item;
      await options.onRejected?.(table, original, failure.error);
    }
  }

  return { pushed, requests, rejected };
}
