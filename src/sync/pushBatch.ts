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
}

export interface PushBatchResult {
  pushed: number;
  requests: number;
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
}

export interface SoftDeleteResult {
  deleted: number;
  requests: number;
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
 * Sin ids no hay request. Si un lote falla, se encola completo cuando el error
 * es reintentable y se relanza; un error no reintentable (RLS) se relanza sin
 * encolar para que la UI muestre la causa.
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
  let requests = 0;

  for (const batch of chunk(unique, batchSize)) {
    requests += 1;
    const { error } = await client.softDelete(table, batch, patch);
    if (error) {
      if (classifySyncError(error).retriable) {
        await options.onRetriableFailure?.(table, batch, error);
      }
      throw error;
    }
    deleted += batch.length;
  }

  return { deleted, requests };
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
 * hicieron. Si un lote falla, invoca `onRetriableFailure` cuando el error es
 * reintentable y relanza el error para que Watermelon reintente el push.
 */
export async function pushRowsBatched(
  client: PushBatchClient,
  table: SyncTable,
  rawRows: RawRow[],
  options: PushBatchOptions,
): Promise<PushBatchResult> {
  const batchSize = options.batchSize ?? PUSH_BATCH_SIZE;
  const rows = toRemoteRows(table, rawRows, options);

  let pushed = 0;
  let requests = 0;

  for (const batch of chunk(rows, batchSize)) {
    requests += 1;
    const { error } = await client.upsert(table, batch);
    if (error) {
      if (classifySyncError(error).retriable) {
        await options.onRetriableFailure?.(table, batch, error);
      }
      throw error;
    }
    pushed += batch.length;
  }

  return { pushed, requests };
}
