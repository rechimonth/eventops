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
import { fieldEncryptionReady } from '../db/keyStore';
import { flushMembersOutbox } from '../lib/membersClient';
import { supabase } from '../lib/supabase';
import { FieldCryptoError } from '../db/fieldCrypto';

let sharedLoop: SyncLoop | null = null;

async function requireLocalEncryption(): Promise<void> {
  const state = await fieldEncryptionReady();
  if (state.status !== 'enabled') {
    throw new FieldCryptoError(
      'NO_KEY',
      `La cola de reintentos permanece bloqueada: cifrado local ${state.status}. ${state.message ?? ''}`.trim(),
    );
  }
}

export function getSharedLoop(): SyncLoop {
  if (sharedLoop) return sharedLoop;
  const client = createSupabaseRetryClient();
  sharedLoop = createSyncLoop({
    sync: () => fullSync(),
    drain: async () => {
      // No abrir ni reintentar payloads personales mientras la llave local
      // no esté disponible: se conserva la cola intacta hasta recuperar SecureStore.
      await requireLocalEncryption();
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
      // The event_members outbox is separate from WatermelonDB. Drain it
      // on startup, reconnection and periodic cycles, but never without a
      // persisted authenticated session (avoid turning logout into an RLS dead letter).
      const { data: auth } = await supabase.auth.getSession();
      if (auth.session?.user?.id) await flushMembersOutbox();
    },
    counts: async () => {
      const [pending, dead] = await Promise.all([pendingCount(), deadLetterCount()]);
      return { pending, dead };
    },
    publish: (next) => useSyncUI.getState().set(next),
    watchNetwork: (onChange) =>
      NetInfo.addEventListener((net) => onChange(Boolean(net.isConnected))),
    watchAppState: (onChange) => {
      const sub = AppState.addEventListener('change', (next) => onChange(next === 'active'));
      return () => sub.remove();
    },
  });
  return sharedLoop;
}
