import { createSingleFlight } from './singleFlight';
import type { SyncFailure, SyncFailureStatus } from './syncErrors';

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
}

export interface SyncLoopDeps {
  /** Ciclo de sincronización. No debe lanzar: devuelve el resultado. */
  sync(): Promise<{ status: Exclude<SyncLoopStatus, 'syncing'>; failure?: SyncFailure }>;
  /** Drenaje de la cola de reintentos. No debe lanzar. */
  drain(): Promise<void>;
  counts(): Promise<SyncLoopCounts>;
  publish(next: SyncLoopState): void;
  /** Alta de red; devuelve la baja. */
  watchNetwork(onChange: (connected: boolean) => void): () => void;
  intervalMs?: number;
}

export interface SyncLoop {
  /** Registra un consumidor; la función devuelta lo da de baja. */
  acquire(): () => void;
  subscriberCount(): number;
  /** Un ciclo completo (drenaje + sync + conteos), deduplicado. */
  syncNow(): Promise<void>;
  /**
   * Solo drena la cola de reintentos y refresca los conteos, sin pull completo.
   * Lo usa la recuperación de cuarentena para reintentar de inmediato.
   */
  drainNow(): Promise<void>;
}

export const DEFAULT_DRAIN_INTERVAL_MS = 60 * 1000;

export function createSyncLoop(deps: SyncLoopDeps): SyncLoop {
  const intervalMs = deps.intervalMs ?? DEFAULT_DRAIN_INTERVAL_MS;
  let subscribers = 0;
  let unwatch: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const refreshCounts = async () => {
    try {
      const { pending, dead } = await deps.counts();
      deps.publish({ pending, dead });
    } catch (error) {
      console.warn('[sync] no se pudieron leer los conteos de la cola', error);
    }
  };

  const drainFlight = createSingleFlight<void>();
  const drainOnce = () =>
    drainFlight.run(async () => {
      try {
        await deps.drain();
      } catch (error) {
        console.warn('[sync] drenaje de reintentos falló', error);
      }
      await refreshCounts();
    });

  const cycleFlight = createSingleFlight<void>();
  const syncNow = () =>
    cycleFlight.run(async () => {
      deps.publish({ state: 'syncing', message: null });
      await drainOnce();
      try {
        const outcome = await deps.sync();
        deps.publish({
          state: outcome.status,
          message: outcome.status === 'ok' ? null : outcome.failure?.message ?? null,
        });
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
      if (!connected) {
        deps.publish({ state: 'offline', message: null });
        void refreshCounts();
        return;
      }
      void syncNow();
    });
    timer = setInterval(() => {
      void drainOnce();
    }, intervalMs);
    // Arranque: drena lo pendiente de sesiones anteriores.
    void drainOnce();
  };

  const stop = () => {
    unwatch?.();
    unwatch = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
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
