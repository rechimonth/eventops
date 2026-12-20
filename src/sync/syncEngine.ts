import { synchronize } from '@nozbe/watermelondb/sync';
import type { SyncPullResult, SyncTableChangeSet } from '@nozbe/watermelondb/sync';
import { database } from '../db/database';
import { SYNC_TABLES } from '../db/watermelonSchema';
import { supabase } from '../lib/supabase';
import { enqueueFailed, RetryRecord } from '../sync/RetryQueue';
import {
  localToRemote,
  type RawRow,
  type SyncTable,
  type TableChanges,
} from './mapping';
import { buildTablePull } from './pullPlan';
import { pullSinceMs } from './cursor';
import {
  cappedMaxUpdatedAtMs,
  makePullPageSource,
  pullTablePaged,
  type PullTableQuery,
} from './pullPager';
import {
  classifySyncError,
  statusForFailure,
  type SyncFailure,
  type SyncFailureStatus,
} from './syncErrors';

// FASE 9/HITO 3: sync() real bidireccional con WatermelonDB.
// - pullChanges: trae TODAS las tablas (incluida la raíz `events`) desde
//   Supabase (updated_at >= cursor - ventana de solape, HITO 8). Incluye
//   tombstones: las filas con
//   is_deleted viajan como ids en `deleted` para que el borrado se propague.
// - pushChanges: sube creados/actualizados; PROHIBIDO el DELETE real: los ids en
//   `deleted` se empujan como is_deleted = true (soft delete).
// - Timestamps: Supabase entrega timestamptz como ISO string; Watermelon los
//   guarda como epoch ms. mapping.ts convierte en ambos sentidos.
// - Conflictos: Last-Write-Wins por last_write_at (reloj LWW) + updated_at.

export type SyncStatus = 'syncing' | 'ok' | SyncFailureStatus;

export interface SyncOutcome {
  status: Exclude<SyncStatus, 'syncing'>;
  failure?: SyncFailure;
}

async function currentUserId(): Promise<string | undefined> {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.user?.id ?? undefined;
  } catch {
    return undefined;
  }
}

export async function fullSync(
  onStatus?: (status: SyncStatus, failure?: SyncFailure) => void,
): Promise<SyncOutcome> {
  onStatus?.('syncing');
  try {
    await synchronize({
      database,
      pullChanges: async ({ lastPulledAt }): Promise<SyncPullResult> => {
        const pullStartedAtMs = Date.now();
        const sinceMs = lastPulledAt ?? 0;
        // HITO 8: ventana de solape. `updated_at = now()` no garantiza orden de
        // commit; releer `cursor - overlap` recupera filas que commiteó tarde.
        const windowStartMs = pullSinceMs(sinceMs);
        const changes: Record<string, TableChanges> = {};
        let watermark = sinceMs;

        // HITO 23: el pull va paginado. Un `select('*')` sin `.range()` se corta
        // en `db-max-rows` (1000 en Supabase) y el cursor avanzaba por encima de
        // las filas no recibidas.
        const source = makePullPageSource(
          (table) => supabase.from(table) as unknown as PullTableQuery,
        );

        for (const table of SYNC_TABLES) {
          const { rows } = await pullTablePaged(table, source, { sinceMs: windowStartMs });
          // `fetchIds()` excluye los borrados locales; buildTablePull los
          // recupera aparte para que el pull no los resucite (ver pullPlan.ts).
          changes[table] = await buildTablePull(table, rows, {
            fetchLocalIds: () => database.get(table).query().fetchIds(),
            fetchDeletedIds: () => database.adapter.getDeletedRecords(table),
          });
          watermark = Math.max(watermark, cappedMaxUpdatedAtMs(rows, pullStartedAtMs));
        }

        return { changes, timestamp: watermark } as SyncPullResult;
      },
      pushChanges: async ({ changes }) => {
        const userId = await currentUserId();
        const nowIso = new Date().toISOString();

        for (const [table, set] of Object.entries(
          changes as Record<string, SyncTableChangeSet>,
        )) {
          const typedTable = table as SyncTable;
          const rows = [...(set.created ?? []), ...(set.updated ?? [])];

          for (const raw of rows) {
            const row = localToRemote(typedTable, raw as RawRow, {
              now: nowIso,
              writer: userId,
            });
            if (typedTable === 'events' && !row.owner_id && userId) {
              row.owner_id = userId;
            }
            const { error } = await supabase.from(typedTable).upsert(row);
            if (error) {
              // Un 403/RLS o un esquema desactualizado no se arregla reintentando:
              // se reporta y Watermelon lo reenvía en el próximo sync.
              if (classifySyncError(error).retriable) {
                const rec: RetryRecord = {
                  id: `${typedTable}:${row.id}:${Date.now()}`,
                  table: typedTable,
                  op: 'upsert',
                  payload: row,
                  attempts: 0,
                  nextRetryAt: Date.now(),
                };
                await enqueueFailed(rec);
              }
              throw error; // corta el push; lo local queda intacto
            }
          }

          // Soft delete: nunca DELETE; se propaga como update { is_deleted: true }.
          for (const id of set.deleted ?? []) {
            const { error } = await supabase
              .from(typedTable)
              .update({ is_deleted: true, updated_at: nowIso, last_write_at: nowIso })
              .eq('id', id);
            if (error) {
              // HITO 4: el borrado que falla se encola como op 'soft-delete' para
              // que el drenaje lo reintente; antes se perdía al abortar el push.
              if (classifySyncError(error).retriable) {
                await enqueueFailed({
                  id: `${typedTable}:${id}:del:${Date.now()}`,
                  table: typedTable,
                  op: 'soft-delete',
                  payload: { id },
                  attempts: 0,
                  nextRetryAt: Date.now(),
                });
              }
              throw error; // Watermelon reintenta el push completo
            }
          }
        }
      },
    });
    onStatus?.('ok');
    return { status: 'ok' };
  } catch (error) {
    // HITO 5: no todo fallo es "offline". Se clasifica la causa real (red, JWT,
    // RLS, esquema) y se expone para que la UI deje de ocultarla.
    const failure = classifySyncError(error);
    const status = statusForFailure(failure);
    console.warn(
      `[sync] ${status} (${failure.kind}${failure.code ? ` ${failure.code}` : ''}): ${failure.message}`,
    );
    onStatus?.(status, failure);
    return { status, failure };
  }
}
