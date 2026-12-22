// HITO 42: cuerpo del push extraído del motor para poder probarlo con
// WatermelonDB real y un cliente falso que aplica las FK de Postgres.
//
// Antes la orquestación del push vivía dentro del `pushChanges` de
// `syncEngine.ts`, atado al singleton `database` + `supabase`. Un test solo
// podía copiar el código. Acá el push completo (orden padre → hijo, lotes,
// soft delete, encolado de fallos reintentables) es una función con cliente
// inyectable; el motor queda como adaptador fino.

import {
  pushRowsBatched,
  softDeleteRowsBatched,
  type PushBatchClient,
  type SoftDeleteClient,
} from './pushBatch';
import { orderRowsForPush, orderedPushableChanges } from './pushOrder';
import type { RawRow, SyncTable } from './mapping';
import type { RetryOp } from './retryDrain';

export interface ChangeSet {
  created?: RawRow[];
  updated?: RawRow[];
  deleted?: string[];
}

/** Cliente de escritura remota: upsert por lote y soft delete por ids. */
export interface PushAllClient extends PushBatchClient, SoftDeleteClient {}

/** Registro que el motor encola para el drenaje de reintentos. */
export interface PendingRetry {
  id: string;
  table: SyncTable;
  op: RetryOp;
  payload: RawRow | { id: string };
}

export interface PushAllOptions {
  /** ISO del push: sella `updated_at` (cursor del servidor). */
  now: string;
  /** auth.uid(): se guarda como `last_writer` y completa `owner_id` en events. */
  writer?: string;
  userId?: string;
  batchSize?: number;
  deleteBatchSize?: number;
  /** Se invoca solo con fallos reintentables, para encolar el lote. */
  enqueue?: (record: PendingRetry) => Promise<void> | void;
}

export interface PushAllResult {
  /** Tablas efectivamente empujadas, en el orden aplicado. */
  tables: SyncTable[];
  rows: number;
  deletes: number;
}

/**
 * Empuja los cambios locales en orden padre → hijo. Un lote fallido se encola
 * completo (si es reintentable) y aborta el push para que WatermelonDB
 * reintente; un fallo no reintentable (RLS) se relanza sin encolar para que la
 * UI muestre la causa real.
 */
export async function pushAllChanges(
  changes: Record<string, ChangeSet>,
  client: PushAllClient,
  options: PushAllOptions,
): Promise<PushAllResult> {
  const ordered = orderedPushableChanges(changes);

  let rows = 0;
  let deletes = 0;

  for (const [table, set] of ordered) {
    const upserts = orderRowsForPush(table, [
      ...(set.created ?? []),
      ...(set.updated ?? []),
    ]);

    if (upserts.length > 0) {
      const result = await pushRowsBatched(client, table, upserts, {
        now: options.now,
        writer: options.writer,
        userId: options.userId,
        batchSize: options.batchSize,
        onRetriableFailure: async (failedTable, failedRows) => {
          for (const row of failedRows) {
            await options.enqueue?.({
              id: `${failedTable}:${row.id}:${Date.now()}`,
              table: failedTable,
              op: 'upsert',
              payload: row,
            });
          }
        },
      });
      rows += result.pushed;
    }

    const deletedIds = set.deleted ?? [];
    if (deletedIds.length > 0) {
      const result = await softDeleteRowsBatched(client, table, deletedIds, {
        now: options.now,
        batchSize: options.deleteBatchSize,
        onRetriableFailure: async (failedTable, failedIds) => {
          for (const id of failedIds) {
            await options.enqueue?.({
              id: `${failedTable}:${id}:del:${Date.now()}`,
              table: failedTable,
              op: 'soft-delete',
              payload: { id },
            });
          }
        },
      });
      deletes += result.deleted;
    }
  }

  return { tables: ordered.map(([table]) => table), rows, deletes };
}
