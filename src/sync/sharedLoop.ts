// HITO 26: bucle de sincronización único por proceso.
//
// Vive fuera de `SyncSemaphore` (componente) para que también lo pueda usar el
// drenaje final de cierre de sesión (HITO 46) sin arrastrar React. El componente
// se monta en varias pantallas; si cada montaje arrancara su propio bucle habría
// dos `synchronize()` concurrentes (WatermelonDB aborta el segundo) y dos
// drenajes en paralelo.

import NetInfo from '@react-native-community/netinfo';
import { AppState } from 'react-native';
import { useSyncUI } from './useSyncUI';
import { fullSync } from './syncEngine';
import {
  asyncStorageRetryStore,
  compactQueue,
  pendingCount,
  deadLetterCount,
} from './RetryQueue';
import { drainRetryQueue } from './retryDrain';
import { createSupabaseRetryClient } from './retryClient';
import { createSyncLoop, type SyncLoop } from './syncLoop';
import { recordLastSyncAt } from './lastSync';
import { recordConflicts } from './conflicts';
import { recordRejected } from './rejectedRows';

let sharedLoop: SyncLoop | null = null;

export function getSharedLoop(): SyncLoop {
  if (sharedLoop) return sharedLoop;
  const client = createSupabaseRetryClient();
  sharedLoop = createSyncLoop({
    sync: () => fullSync(),
    drain: async () => {
      // HITO 28: antes de drenar, colapsa entradas heredadas de la misma fila
      // (una por cada fallo) en una sola, con el payload más nuevo.
      await compactQueue();
      const result = await drainRetryQueue(asyncStorageRetryStore, client);
      if (result.locked > 0) {
        // HITO 55: esto NO es "sin conexión"; es un dato que no se puede abrir
        // (llave perdida o de otro dispositivo). Se dice explícito.
        console.warn(
          `[sync] ${result.locked} cambio(s) con payload cifrado ilegible pasaron a cuarentena.`,
        );
      }
      if (result.deadLettered > 0) {
        console.warn(
          `[sync] ${result.deadLettered} cambio(s) agotaron los reintentos (dead-letter).`,
        );
      }
    },
    counts: async () => {
      const [pending, dead] = await Promise.all([pendingCount(), deadLetterCount()]);
      return { pending, dead };
    },
    publish: (next) => {
      // HITO 84: un 'ok' es un pull completo exitoso. Se registra el instante
      // (en memoria para la UI al instante y en disco para sobrevivir al cierre).
      if (next.state === 'ok') {
        const now = Date.now();
        void recordLastSyncAt(now);
        // HITO 85: si este pull fusionó ediciones, se persiste el resumen acotado
        // para que sobreviva al cierre y se muestre en el semáforo.
        if (next.conflicts && next.conflicts.total > 0) {
          void recordConflicts(next.conflicts);
        }
        // HITO 86: el resumen de rechazos se persiste (o se borra, si ya no hay)
        // para que el aviso sobreviva al cierre y desaparezca al corregirse.
        void recordRejected(next.rejected ?? { total: 0, byTable: {}, items: [] });
        useSyncUI.getState().set({ ...next, lastSyncAt: now });
        return;
      }
      useSyncUI.getState().set(next);
    },
    watchNetwork: (onChange) =>
      NetInfo.addEventListener((net) => onChange(Boolean(net.isConnected))),
    watchAppState: (onChange) => {
      const sub = AppState.addEventListener('change', (next) => onChange(next === 'active'));
      return () => sub.remove();
    },
  });
  return sharedLoop;
}
