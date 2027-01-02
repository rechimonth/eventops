import { createSingleFlight } from './singleFlight';
import { createSerialQueue } from './serialQueue';
import type { SyncFailure, SyncFailureStatus } from './syncErrors';
import type { ConflictSummary } from './conflicts';
import type { RejectedSummary } from './rejectedRows';

/**
 * HITO 26: un solo bucle de sincronización para toda la app.
 *
 * `SyncSemaphore` se monta en el layout y en varias pantallas. Con la lógica
 * dentro del `useEffect` de cada instancia, cada montaje abría su propia
 * suscripción a NetInfo, su propio temporizador y su propio `fullSync()`. Dos
 * `synchronize()` concurrentes sobre la misma base hacen que WatermelonDB aborte
 * el segundo ("Concurrent synchronization is not allowed"), y el drenaje de la
 * cola se ejecuta dos veces a la vez.
 *
 * Este coordinador es único por proceso: la primera adquisición arranca la
 * suscripción y el temporizador, la última liberación los apaga, y los ciclos
 * (drenaje + sync) se deduplican con `createSingleFlight`.
 */

export type SyncLoopStatus = 'syncing' | 'ok' | SyncFailureStatus;

export interface SyncLoopCounts {
  pending: number;
  dead: number;
}

export interface SyncLoopState {
  state?: SyncLoopStatus;
  pending?: number;
  dead?: number;
  message?: string | null;
  /** HITO 85: resumen de conflictos del último pull, o `null` si no hubo. */
  conflicts?: ConflictSummary | null;
  /** HITO 86: cambios rechazados para siempre por el servidor, o `null`. */
  rejected?: RejectedSummary | null;
}

export interface SyncLoopDeps {
  /** Ciclo de sincronización. No debe lanzar: devuelve el resultado. */
  sync(): Promise<{
    status: Exclude<SyncLoopStatus, 'syncing'>;
    failure?: SyncFailure;
    conflicts?: ConflictSummary;
    rejected?: RejectedSummary;
  }>;
  /** Drenaje de la cola de reintentos. No debe lanzar. */
  drain(): Promise<void>;
  counts(): Promise<SyncLoopCounts>;
  publish(next: SyncLoopState): void;
  /** Alta de red; devuelve la baja. */
  watchNetwork(onChange: (connected: boolean) => void): () => void;
  /** Alta/baja de foco de la app (AppState en React Native). Opcional en tests. */
  watchAppState?: (onChange: (active: boolean) => void) => () => void;
  intervalMs?: number;
  /** Cadencia del pull completo en segundo plano. */
  syncIntervalMs?: number;
}

export interface SyncLoop {
  /** Registra un consumidor; la función devuelta lo da de baja. */
  acquire(): () => void;
  subscriberCount(): number;
  /** Un ciclo completo (drenaje + sync + conteos), deduplicado. */
  syncNow(): Promise<void>;
  /**
   * Solo drena la cola de reintentos y refresca los conteos, sin pull completo.
   * Lo usa la recuperación de cuarentena para reintentar de inmediato: el
   * drenaje que devuelve esta promesa arranca **después** de esta llamada, así
   * que ve los registros reencolados por el llamador (HITO 114).
   */
  drainNow(): Promise<void>;
}

export const DEFAULT_DRAIN_INTERVAL_MS = 60 * 1000;

/**
 * HITO 39: sin este temporizador, una sesión que permanece online solo
 * sincronizaba al montar y al reconectar la red; los cambios de otro
 * dispositivo no llegaban nunca. Se separa del drenaje (60 s) porque un pull
 * completo cada minuto es innecesario y gasta batería/datos.
 */
export const DEFAULT_SYNC_INTERVAL_MS = 5 * 60 * 1000;

export function createSyncLoop(deps: SyncLoopDeps): SyncLoop {
  const intervalMs = deps.intervalMs ?? DEFAULT_DRAIN_INTERVAL_MS;
  const syncIntervalMs = deps.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
  let subscribers = 0;
  let online = true;
  let unwatch: (() => void) | null = null;
  let unwatchAppState: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let syncTimer: ReturnType<typeof setInterval> | null = null;

  const refreshCounts = async () => {
    try {
      const { pending, dead } = await deps.counts();
      deps.publish({ pending, dead });
    } catch (error) {
      console.warn('[sync] no se pudieron leer los conteos de la cola', error);
    }
  };

  // HITO 114: el drenaje explícito (recuperación de cuarentena) tiene que
  // arrancar DESPUÉS del encolado que lo motivó. Con `createSingleFlight` se unía
  // a la corrida en vuelo —que ya había tomado su foto de los registros
  // vencidos—, así que el botón "Reintentar" no reintentaba nada hasta el tick
  // siguiente (60 s). Es el mismo motivo por el que HITO 80 usa una cola serial
  // en `refreshPayments`: una petición que necesita datos escritos después del
  // inicio de la corrida en vuelo no puede compartirla.
  const drainChain = createSerialQueue();
  const drainTask = async () => {
    try {
      await deps.drain();
    } catch (error) {
      console.warn('[sync] drenaje de reintentos falló', error);
    }
    await refreshCounts();
  };
  const drainOnce = () => drainChain.run(drainTask);

  const cycleFlight = createSingleFlight<void>();
  const syncNow = () =>
    cycleFlight.run(async () => {
      deps.publish({ state: 'syncing', message: null });
      await drainOnce();
      try {
        const outcome = await deps.sync();
        const next: SyncLoopState = {
          state: outcome.status,
          message: outcome.status === 'ok' ? null : outcome.failure?.message ?? null,
        };
        // HITO 85: sólo un pull exitoso redefine los conflictos; un error no borra
        // el último resumen conocido.
        if (outcome.status === 'ok') {
          next.conflicts = outcome.conflicts ?? null;
          // HITO 86: los rechazos sólo se redefinen con un pull+push exitoso.
          next.rejected = outcome.rejected ?? null;
        }
        deps.publish(next);
      } catch (error) {
        deps.publish({
          state: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
      await refreshCounts();
    });

  const start = () => {
    unwatch = deps.watchNetwork((connected) => {
      online = connected;
      if (!connected) {
        deps.publish({ state: 'offline', message: null });
        void refreshCounts();
        return;
      }
      void syncNow();
    });
    timer = setInterval(() => {
      // HITO 114: la cola serial ejecuta cada pedido. Sin este guardia, un
      // drenaje lento (red mala) apilaría una corrida por tick y las ejecutaría
      // todas seguidas mucho después.
      if (drainChain.size() === 0) void drainOnce();
    }, intervalMs);
    syncTimer = setInterval(() => {
      if (online) void syncNow();
    }, syncIntervalMs);
    if (deps.watchAppState) {
      unwatchAppState = deps.watchAppState((active) => {
        // Al volver del segundo plano el pull puede estar desactualizado: se
        // sincroniza de inmediato (sin esperar al temporizador de 5 min).
        if (active && online) void syncNow();
      });
    }
    // Arranque: drena lo pendiente de sesiones anteriores.
    void drainOnce();
  };

  const stop = () => {
    unwatch?.();
    unwatch = null;
    unwatchAppState?.();
    unwatchAppState = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  };

  return {
    subscriberCount: () => subscribers,
    syncNow,
    drainNow: () => drainOnce(),
    acquire() {
      subscribers += 1;
      if (subscribers === 1) start();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        subscribers -= 1;
        if (subscribers === 0) stop();
      };
    },
  };
}
