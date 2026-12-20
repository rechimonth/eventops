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
