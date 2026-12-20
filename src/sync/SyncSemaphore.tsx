import React, { useEffect } from 'react';
import { Text } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useSyncUI, SEMAPHORE } from './useSyncUI';
import { fullSync } from './syncEngine';
import { asyncStorageRetryStore, pendingCount, deadLetterCount } from './RetryQueue';
import { drainRetryQueue } from './retryDrain';
import { createSupabaseRetryClient } from './retryClient';
import { createSyncLoop, type SyncLoop } from './syncLoop';

// FASE 9/HITO 4: semáforo + NetInfo + drenaje EFECTIVO de la cola de reintentos.
// HITO 26: el bucle vive en un coordinador único por proceso. El componente se
// monta en el layout y en varias pantallas; si cada montaje arrancara su propio
// bucle habría dos `synchronize()` concurrentes (WatermelonDB aborta el segundo)
// y dos drenajes en paralelo.
let sharedLoop: SyncLoop | null = null;

function getSharedLoop(): SyncLoop {
  if (sharedLoop) return sharedLoop;
  const client = createSupabaseRetryClient();
  sharedLoop = createSyncLoop({
    sync: () => fullSync(),
    drain: async () => {
      const result = await drainRetryQueue(asyncStorageRetryStore, client);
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
    publish: (next) => useSyncUI.getState().set(next),
    watchNetwork: (onChange) =>
      NetInfo.addEventListener((net) => onChange(Boolean(net.isConnected))),
  });
  return sharedLoop;
}

export function SyncSemaphore() {
  const { state, pending, dead, message } = useSyncUI();

  useEffect(() => getSharedLoop().acquire(), []);

  const s = SEMAPHORE[state];
  const pendingSuffix = pending > 0 ? ` (${pending} pendientes)` : '';
  const deadSuffix = dead > 0 ? ` · ${dead} en cuarentena` : '';
  const messageSuffix = message ? ` · ${message.slice(0, 120)}` : '';
  return (
    <Text numberOfLines={2}>
      {s.dot} {s.label}
      {pendingSuffix}
      {deadSuffix}
      {messageSuffix}
    </Text>
  );
}
