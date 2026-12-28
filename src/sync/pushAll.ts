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
  /**
   * HITO 86: se invoca por cada fila que el servidor rechaza para siempre
   * (RLS, constraint, esquema). No aborta el push: la fila queda pendiente y se
   * reporta, y el resto de la cola sigue.
   */
  onRejected?: (
    table: SyncTable,
    row: RawRow | { id: string },
    error: unknown,
    op: RetryOp,
  ) => Promise<void> | void;
}

/** HITO 86: fila rechazada de forma permanente en esta corrida. */
export interface RejectedPush {
  table: SyncTable;
  id: string;
  error: unknown;
  op: RetryOp;
}

export interface PushAllResult {
  /** Tablas efectivamente empujadas, en el orden aplicado. */
  tables: SyncTable[];
  rows: number;
  deletes: number;
  /** HITO 86: filas que el servidor nunca aceptará, para cuarentena visible. */
  rejected: RejectedPush[];
}

/**
 * Empuja los cambios locales en orden padre → hijo. Un lote fallido de forma
 * reintentable se encola completo y aborta el push para que WatermelonDB
 * reintente. Un fallo permanente (HITO 86) se aísla por fila: no aborta, el
 * resto de la tabla y de las tablas siguientes se empuja, y la fila se reporta
 * en `rejected` para que el motor la declare rechazada (`experimentalRejectedIds`)
 * y el semáforo la muestre con su causa.
 */
export async function pushAllChanges(
  changes: Record<string, ChangeSet>,
  client: PushAllClient,
  options: PushAllOptions,
): Promise<PushAllResult> {
  const ordered = orderedPushableChanges(changes);

  let rows = 0;
  let deletes = 0;
  const rejected: RejectedPush[] = [];

  const noteRejected = async (
    table: SyncTable,
    row: RawRow | { id: string },
    error: unknown,
    op: RetryOp,
  ) => {
    rejected.push({ table, id: String(row.id ?? ''), error, op });
    await options.onRejected?.(table, row, error, op);
  };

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
        onRejected: (failedTable, row, error) =>
          noteRejected(failedTable, row, error, 'upsert'),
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
        onRejected: (failedTable, id, error) =>
          noteRejected(failedTable, { id }, error, 'soft-delete'),
      });
      deletes += result.deleted;
    }
  }

  return { tables: ordered.map(([table]) => table), rows, deletes, rejected };
}
