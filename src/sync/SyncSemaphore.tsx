import React, { useCallback, useEffect, useState } from 'react';
import { AppState, Pressable, Text, View } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useSyncUI, SEMAPHORE } from './useSyncUI';
import { fullSync } from './syncEngine';
import {
  asyncStorageRetryStore,
  compactQueue,
  pendingCount,
  deadLetterCount,
  loadDeadLetters,
  requeueDeadLetters,
  discardDeadLetter,
} from './RetryQueue';
import { drainRetryQueue, type RetryRecord } from './retryDrain';
import { createSupabaseRetryClient } from './retryClient';
import { createSyncLoop, type SyncLoop } from './syncLoop';

// FASE 9/HITO 4: semáforo + NetInfo + drenaje EFECTIVO de la cola de reintentos.
// HITO 26: el bucle vive en un coordinador único por proceso. El componente se
// monta en el layout y en varias pantallas; si cada montaje arrancara su propio
// bucle habría dos `synchronize()` concurrentes (WatermelonDB aborta el segundo)
// y dos drenajes en paralelo.
// HITO 27: la cuarentena deja de ser solo un número. Se puede revisar y
// reintentar (vuelve a la cola con intentos a cero) o descartar registro a
// registro, de forma explícita.
let sharedLoop: SyncLoop | null = null;

function getSharedLoop(): SyncLoop {
  if (sharedLoop) return sharedLoop;
  const client = createSupabaseRetryClient();
  sharedLoop = createSyncLoop({
    sync: () => fullSync(),
    drain: async () => {
      // HITO 28: antes de drenar, colapsa entradas heredadas de la misma fila
      // (una por cada fallo) en una sola, con el payload más nuevo.
      await compactQueue();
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
    watchAppState: (onChange) => {
      const sub = AppState.addEventListener('change', (next) => onChange(next === 'active'));
      return () => sub.remove();
    },
  });
  return sharedLoop;
}

const monospace = { fontFamily: 'monospace' as const };

export function SyncSemaphore() {
  const { state, pending, dead, message } = useSyncUI();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<RetryRecord[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => getSharedLoop().acquire(), []);

  const refresh = useCallback(async () => {
    const list = await loadDeadLetters();
    setItems(list);
    useSyncUI.getState().set({ dead: list.length });
  }, []);

  useEffect(() => {
    if (open) void refresh();
  }, [open, dead, refresh]);

  const requeue = async (ids?: string[]) => {
    if (busy) return;
    setBusy(true);
    try {
      await requeueDeadLetters(ids);
      await refresh();
      await getSharedLoop().drainNow();
    } finally {
      setBusy(false);
    }
  };

  const discard = async (id: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await discardDeadLetter(id);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const s = SEMAPHORE[state];
  const pendingSuffix = pending > 0 ? ` (${pending} pendientes)` : '';
  const deadSuffix = dead > 0 ? ` · ${dead} en cuarentena` : '';
  const messageSuffix = message ? ` · ${message.slice(0, 120)}` : '';

  return (
    <View>
      <Text numberOfLines={2}>
        {s.dot} {s.label}
        {pendingSuffix}
        {deadSuffix}
        {messageSuffix}
      </Text>

      {dead > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Revisar ${dead} cambios en cuarentena`}
          onPress={() => setOpen((v) => !v)}
        >
          <Text style={[monospace, { color: '#F0B429' }]}>
            🧯 {dead} en cuarentena · {open ? 'ocultar' : 'revisar'}
          </Text>
        </Pressable>
      ) : null}

      {open && dead > 0 ? (
        <View style={{ paddingVertical: 4 }}>
          {items.map((rec) => (
            <View
              key={rec.id}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingVertical: 2,
              }}
            >
              <Text numberOfLines={1} style={[monospace, { flexShrink: 1 }]}>
                {rec.table} · {rec.op} · {rec.attempts} intentos
              </Text>
              <View style={{ flexDirection: 'row' }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Reintentar ${rec.table} ${rec.id}`}
                  disabled={busy}
                  onPress={() => void requeue([rec.id])}
                >
                  <Text style={[monospace, { color: '#4ADE80', marginHorizontal: 6 }]}>
                    Reintentar
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Descartar ${rec.table} ${rec.id}`}
                  disabled={busy}
                  onPress={() => void discard(rec.id)}
                >
                  <Text style={[monospace, { color: '#FF6B6B' }]}>Descartar</Text>
                </Pressable>
              </View>
            </View>
          ))}
          {items.length > 1 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Reintentar toda la cuarentena"
              disabled={busy}
              onPress={() => void requeue()}
            >
              <Text style={[monospace, { color: '#4ADE80', marginTop: 4 }]}>
                Reintentar todo
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
