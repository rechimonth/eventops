import { synchronize } from '@nozbe/watermelondb/sync';
import type { SyncPullResult } from '@nozbe/watermelondb/sync';
import { database } from '../db/database';
import { fieldEncryptionReady } from '../db/keyStore';
import { SYNC_TABLES } from '../db/watermelonSchema';
import { supabase } from '../lib/supabase';
import { enqueueFailed, RetryRecord } from '../sync/RetryQueue';
import { type TableChanges } from './mapping';
import { pushAllChanges, type ChangeSet, type PushAllClient } from './pushAll';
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
import { createSingleFlight } from './singleFlight';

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

async function runSync(): Promise<SyncOutcome> {
  try {
    // HITO 54: sin la llave instalada, un pull escribiría en claro lo que debe
    // quedar cifrado. Se espera la decisión (idempotente) antes de sincronizar.
    const crypto = await fieldEncryptionReady();
    if (crypto.status !== 'enabled') {
      const message = `Sincronización bloqueada: cifrado local no disponible (${crypto.status}). ${crypto.message ?? ''}`.trim();
      const error = new Error(message);
      error.name = 'FieldCryptoError';
      Object.assign(error, { code: 'NO_KEY' });
      throw error;
    }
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
        const pushClient: PushAllClient = {
          upsert: (table, rows) =>
            supabase.from(table).upsert(rows) as unknown as Promise<{ error: unknown }>,
          softDelete: (target, ids, patch) =>
            supabase
              .from(target)
              .update(patch)
              .in('id', ids) as unknown as Promise<{ error: unknown }>,
        };

        // HITO 42: el push va ordenado padre → hijo (events antes que sus hijos)
        // y filtra audit_logs (pull-only). Antes, el orden dependía del orden de
        // las colecciones: si un hijo se empujaba primero, la FK abortaba el
        // sync completo y el ciclo siguiente repetía el mismo orden (livelock).
        await pushAllChanges(
          changes as unknown as Record<string, ChangeSet>,
          pushClient,
          {
            now: nowIso,
            writer: userId,
            userId,
            enqueue: async (record) => {
              const rec: RetryRecord = {
                ...record,
                attempts: 0,
                nextRetryAt: Date.now(),
              };
              await enqueueFailed(rec);
            },
          },
        );
      },
    });
    return { status: 'ok' };
  } catch (error) {
    // HITO 5: no todo fallo es "offline". Se clasifica la causa real (red, JWT,
    // RLS, esquema) y se expone para que la UI deje de ocultarla.
    const failure = classifySyncError(error);
    const status = statusForFailure(failure);
    console.warn(
      `[sync] ${status} (${failure.kind}${failure.code ? ` ${failure.code}` : ''}): ${failure.message}`,
    );
    return { status, failure };
  }
}

// HITO 26: un solo `synchronize()` a la vez en toda la app. WatermelonDB aborta
// la segunda llamada concurrente ("Concurrent synchronization is not allowed"),
// así que las llamadas simultáneas comparten la ejecución en vuelo y cada
// llamador recibe el estado final.
const syncFlight = createSingleFlight<SyncOutcome>();
const statusListeners = new Set<(status: SyncStatus, failure?: SyncFailure) => void>();
let syncPausedForLocalMaintenance = false;

/**
 * Stops both interactive and headless fullSync callers. The shared loop is
 * paused by the backup coordinator as well; this second gate covers Expo
 * background-fetch invocations that call fullSync directly.
 */
export async function pauseFullSyncForLocalMaintenance(): Promise<void> {
  syncPausedForLocalMaintenance = true;
  // If a sync is already running, SingleFlight returns that exact promise.
  // If idle, this creates and completes a no-op barrier in the same flight.
  await syncFlight.run(async () => ({ status: 'ok' }));
}

export function resumeFullSyncAfterLocalMaintenance(): void {
  syncPausedForLocalMaintenance = false;
}

export function fullSync(
  onStatus?: (status: SyncStatus, failure?: SyncFailure) => void,
): Promise<SyncOutcome> {
  if (syncPausedForLocalMaintenance) {
    const failure: SyncFailure = {
      kind: 'offline',
      message: 'Sincronización pospuesta durante el mantenimiento de datos locales.',
      retriable: true,
    };
    onStatus?.('offline', failure);
    return Promise.resolve({ status: 'offline', failure });
  }
  if (onStatus) {
    statusListeners.add(onStatus);
    onStatus('syncing');
  }

  const run = syncFlight.run(async () => {
    const outcome = await runSync();
    for (const listener of statusListeners) listener(outcome.status, outcome.failure);
    return outcome;
  });

  if (!onStatus) return run;
  return run.finally(() => {
    statusListeners.delete(onStatus);
  });
}
