import { synchronize } from '@nozbe/watermelondb/sync';
import type { SyncPullResult, SyncTableChangeSet } from '@nozbe/watermelondb/sync';
import { database } from '../db/database';
import { SYNC_TABLES } from '../db/watermelonSchema';
import { supabase } from '../lib/supabase';
import { enqueueFailed, RetryRecord } from '../sync/RetryQueue';
import {
  localToRemote,
  maxUpdatedAtMs,
  splitRemoteRows,
  type RawRow,
  type SyncTable,
  type TableChanges,
} from './mapping';

// FASE 9/HITO 3: sync() real bidireccional con WatermelonDB.
// - pullChanges: trae TODAS las tablas (incluida la raíz `events`) desde
//   Supabase (updated_at > lastPulledAt). Incluye tombstones: las filas con
//   is_deleted viajan como ids en `deleted` para que el borrado se propague.
// - pushChanges: sube creados/actualizados; PROHIBIDO el DELETE real: los ids en
//   `deleted` se empujan como is_deleted = true (soft delete).
// - Timestamps: Supabase entrega timestamptz como ISO string; Watermelon los
//   guarda como epoch ms. mapping.ts convierte en ambos sentidos.
// - Conflictos: Last-Write-Wins por last_write_at (reloj LWW) + updated_at.

export type SyncStatus = 'syncing' | 'ok' | 'offline' | 'error';

async function currentUserId(): Promise<string | undefined> {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.user?.id ?? undefined;
  } catch {
    return undefined;
  }
}

export async function fullSync(onStatus?: (s: SyncStatus) => void) {
  onStatus?.('syncing');
  try {
    await synchronize({
      database,
      pullChanges: async ({ lastPulledAt }): Promise<SyncPullResult> => {
        const sinceMs = lastPulledAt ?? 0;
        const sinceIso = new Date(sinceMs).toISOString();
        const changes: Record<string, TableChanges> = {};
        let watermark = sinceMs;

        for (const table of SYNC_TABLES) {
          const base = supabase.from(table).select('*');
          const query = sinceMs > 0 ? base.gt('updated_at', sinceIso) : base;
          const { data, error } = await query;
          if (error) throw error;

          const rows = (data ?? []) as RawRow[];
          const localIds = new Set(
            (await database.get(table).query().fetchIds()).map(String),
          );
          changes[table] = splitRemoteRows(table, rows, localIds);
          watermark = Math.max(watermark, maxUpdatedAtMs(rows));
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
              const rec: RetryRecord = {
                id: `${typedTable}:${row.id}:${Date.now()}`,
                table: typedTable,
                op: 'upsert',
                payload: row,
                attempts: 0,
                nextRetryAt: Date.now(),
              };
              await enqueueFailed(rec);
              throw error; // corta el push; lo local queda intacto y reintenta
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
              await enqueueFailed({
                id: `${typedTable}:${id}:del:${Date.now()}`,
                table: typedTable,
                op: 'soft-delete',
                payload: { id },
                attempts: 0,
                nextRetryAt: Date.now(),
              });
              throw error; // Watermelon reintenta el push completo
            }
          }
        }
      },
    });
    onStatus?.('ok');
  } catch {
    onStatus?.('offline'); // red inestable: Guardado Local, reintento programado
  }
}
