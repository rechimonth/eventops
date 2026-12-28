import { synchronize } from '@nozbe/watermelondb/sync';
import type { SyncPullResult } from '@nozbe/watermelondb/sync';
import { database } from '../db/database';
import { fieldEncryptionReady } from '../db/keyStore';
import { supabase } from '../lib/supabase';
import { enqueueFailed, RetryRecord } from '../sync/RetryQueue';
import { pushAllChanges, type ChangeSet, type PushAllClient } from './pushAll';
import {
  buildPullCycle,
  readLastPulledAt,
  type LocalCursorStore,
  type PullCycleDeps,
} from './pullCycle';
import { canScopePull, PAYMENTS_SCOPE, shouldPushInScope, type PullScope } from './pullScope';
import { makePullPageSource, type PullTableQuery } from './pullPager';
import {
  classifySyncError,
  statusForFailure,
  type SyncFailure,
  type SyncFailureStatus,
} from './syncErrors';
import { createSingleFlight } from './singleFlight';
import { createSerialQueue } from './serialQueue';
import { createConflictCollector, type ConflictSummary } from './conflicts';
import {
  createRejectedCollector,
  deletedRejectEntry,
  partitionUnchangedRejects,
  readRejected,
  type RejectedSummary,
} from './rejectedRows';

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
// - HITO 81: el armado del pull vive en `pullCycle` y acepta un alcance por
//   tabla. `refreshPayments()` refresca sólo `payments` (lo que necesita el
//   panel de cobros) sin avanzar el cursor global y sin empujar.

export type SyncStatus = 'syncing' | 'ok' | SyncFailureStatus;

export interface SyncOutcome {
  status: Exclude<SyncStatus, 'syncing'>;
  failure?: SyncFailure;
  /** HITO 85: fusiones LWW detectadas en este pull (sólo si hubo alguna). */
  conflicts?: ConflictSummary;
  /** HITO 86: cambios que el servidor rechazó para siempre (sólo si hubo). */
  rejected?: RejectedSummary;
}

async function currentUserId(): Promise<string | undefined> {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.user?.id ?? undefined;
  } catch {
    return undefined;
  }
}

async function runSync(scope: PullScope = null): Promise<SyncOutcome> {
  let pushRejected: RejectedSummary | undefined;
  try {
    // HITO 54: sin la llave instalada, un pull escribiría en claro lo que debe
    // quedar cifrado. Se espera la decisión (idempotente) antes de sincronizar.
    const crypto = await fieldEncryptionReady();
    if (crypto.status !== 'enabled') {
      console.warn(`[sync] cifrado en reposo ${crypto.status}: ${crypto.message ?? ''}`.trim());
    }

    // HITO 81: el modo dirigido se decide ANTES de `synchronize` porque también
    // decide si se declara la fase de push (ver pullScope.ts).
    const lastPulledAtBefore =
      scope === null
        ? null
        : await readLastPulledAt(database.adapter as unknown as LocalCursorStore);
    const scoped = scope !== null && canScopePull(scope, lastPulledAtBefore);
    const effectiveScope: PullScope = scoped ? scope : null;

    const cycleDeps: PullCycleDeps = {
      // HITO 23: el pull va paginado. Un `select('*')` sin `.range()` se corta
      // en `db-max-rows` (1000 en Supabase) y el cursor avanzaba por encima de
      // las filas no recibidas.
      pageSource: makePullPageSource(
        (table) => supabase.from(table) as unknown as PullTableQuery,
      ),
      // `fetchIds()` excluye los borrados locales; `buildTablePull` los recupera
      // aparte para que el pull no resucite (ver pullPlan.ts).
      localStateFor: (table) => ({
        fetchLocalIds: () => database.get(table).query().fetchIds(),
        fetchDeletedIds: () => database.adapter.getDeletedRecords(table),
      }),
    };

    const collector = createConflictCollector();

    await synchronize({
      database,
      pullChanges: async ({ lastPulledAt }): Promise<SyncPullResult> => {
        const cycle = await buildPullCycle(cycleDeps, {
          lastPulledAt: lastPulledAt ?? null,
          scope: effectiveScope,
          startedAtMs: Date.now(),
        });
        return { changes: cycle.changes, timestamp: cycle.timestamp } as SyncPullResult;
      },
      // Sin fase de push en modo dirigido: declarar `pushChanges` —aun vacía—
      // haría que WatermelonDB marque como sincronizado lo que nunca se subió.
      pushChanges: shouldPushInScope(effectiveScope)
        ? async ({ changes }) => {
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

            // HITO 86: las filas que ya fueron rechazadas con este mismo payload
            // no se reenvían (el servidor las rechazaría igual). Siguen sucias en
            // WatermelonDB y se declaran rechazadas otra vez, para que no se
            // pierda el cambio ni se martille el servidor cada 5 minutos.
            const collector = createRejectedCollector();
            const previous = await readRejected();
            const partitioned = partitionUnchangedRejects(
              changes as unknown as Parameters<typeof partitionUnchangedRejects>[0],
              previous,
            );
            for (const entry of partitioned.carried) collector.carry(entry);

            // HITO 42: el push va ordenado padre → hijo (events antes que sus
            // hijos) y filtra audit_logs (pull-only). Antes, el orden dependía
            // del orden de las colecciones: si un hijo se empujaba primero, la
            // FK abortaba el sync completo y el ciclo siguiente repetía el mismo
            // orden (livelock).
            await pushAllChanges(
              partitioned.changes as unknown as Record<string, ChangeSet>,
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
                // HITO 86: un rechazo permanente no aborta el push; se anota con
                // su causa y la fila queda pendiente y visible.
                onRejected: (table, row, error, op) => {
                  const now = Date.now();
                  if (op === 'soft-delete') {
                    collector.carry(
                      deletedRejectEntry(String(table), String(row.id ?? ''), error, now),
                    );
                    return;
                  }
                  collector.reject(String(table), row, error, now);
                },
              },
            );

            const summary = collector.summary();
            if (summary.total > 0) pushRejected = summary;
            // WatermelonDB sólo marca sincronizado lo que NO está acá; estas
            // filas quedan sucias para reintentarse cuando cambien o se pidan.
            return { experimentalRejectedIds: collector.rejectedIds() };
          }
        : undefined,
      // HITO 85: hook de WatermelonDB para observar cada fusión. Se devuelve
      // `resolved` sin tocar (comportamiento por defecto) y sólo se anota la
      // tabla + columnas locales que ganaron. Con `payments` (pull-only) no hay
      // cambios locales, así que nunca aporta conflictos.
      conflictResolver: (table, local, _remote, resolved) => {
        collector.resolve(String(table), local);
        return resolved;
      },
    });
    const conflicts = collector.summary();
    const outcome: SyncOutcome = conflicts.total > 0 ? { status: 'ok', conflicts } : { status: 'ok' };
    // HITO 86: los rechazos permanentes conviven con un pull correcto: el estado
    // global sigue siendo 'ok' (lo demás se sincronizó) y el semáforo los muestra
    // aparte, con su causa, para que no queden escondidos detrás de un verde.
    if (pushRejected && pushRejected.total > 0) outcome.rejected = pushRejected;
    return outcome;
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
// HITO 80: todas las corridas pasan por esta cola. La deduplicación de
// `syncFlight` sigue intacta (dos `fullSync()` simultáneos comparten corrida),
// pero `refreshSync` encola una corrida NUEVA detrás de la que esté en vuelo en
// lugar de unirse a ella.
const syncQueue = createSerialQueue();
const statusListeners = new Set<(status: SyncStatus, failure?: SyncFailure) => void>();

export function fullSync(
  onStatus?: (status: SyncStatus, failure?: SyncFailure) => void,
): Promise<SyncOutcome> {
  if (onStatus) {
    statusListeners.add(onStatus);
    onStatus('syncing');
  }

  const run = syncFlight.run(async () => {
    const outcome = await syncQueue.run(() => runSync());
    for (const listener of statusListeners) listener(outcome.status, outcome.failure);
    return outcome;
  });

  if (!onStatus) return run;
  return run.finally(() => {
    statusListeners.delete(onStatus);
  });
}

/**
 * HITO 80: pull nuevo que arranca DESPUÉS de lo que ya esté en vuelo.
 *
 * `fullSync()` deduplica: si el bucle periódico está sincronizando cuando se
 * pide un refresco, el llamador recibe esa corrida, que puede haber leído
 * `payments` antes de que el servidor escribiera el cobro recién conciliado.
 * Acá se espera el turno y se corre un ciclo completo nuevo, de modo que el
 * resultado que se devuelve sí incluye lo escrito antes de pedirlo.
 */
export function refreshSync(): Promise<SyncOutcome> {
  return syncQueue.run(() => runSync());
}

/**
 * HITO 81: refresco dirigido de `payments`.
 *
 * Es lo único que necesita el panel COBROS después de conciliar, y cuesta una
 * tabla en vez de siete. Dos garantías que lo hacen seguro:
 *
 * - **No avanza el cursor global.** Si lo moviera a "ahora" habiendo leído sólo
 *   `payments`, los cambios de las otras seis tablas entre el cursor viejo y el
 *   nuevo nunca se pedirían (hueco permanente en el espejo local).
 * - **No empuja.** WatermelonDB marca TODO cambio local como sincronizado apenas
 *   `pushChanges` devuelve, aunque no haya subido nada; por eso en modo dirigido
 *   la fase de push no se declara y el trabajo pendiente sigue pendiente.
 *
 * Sin cursor previo (primer sync) no hay ventana "desde": cae al ciclo completo.
 */
export function refreshPayments(): Promise<SyncOutcome> {
  return syncQueue.run(() => runSync(PAYMENTS_SCOPE));
}
