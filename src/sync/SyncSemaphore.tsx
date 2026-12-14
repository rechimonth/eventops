import React, { useEffect } from 'react';
import { Text } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useSyncUI, SEMAPHORE } from './useSyncUI';
import { fullSync } from './syncEngine';
import { asyncStorageRetryStore, pendingCount, deadLetterCount } from './RetryQueue';
import { drainRetryQueue } from './retryDrain';
import { createSupabaseRetryClient } from './retryClient';

// FASE 9/HITO 4: semáforo + NetInfo + drenaje EFECTIVO de la cola de reintentos.
// El drenaje corre en tres momentos (antes solo en el evento de red):
//   1) al montar la app (arranque),
//   2) cuando vuelve la conectividad,
//   3) por temporizador, para reintentos que vencen sin cambio de red.
// Los cambios que agotan MAX_ATTEMPTS pasan a dead-letter y se reportan; no se
// descartan en silencio.
const DRAIN_INTERVAL_MS = 60 * 1000;

export function SyncSemaphore() {
  const { state, pending, dead, message, set } = useSyncUI();

  useEffect(() => {
    const client = createSupabaseRetryClient();
    let active = true;
    let draining = false;

    const refreshCounts = async () => {
      const [p, d] = await Promise.all([pendingCount(), deadLetterCount()]);
      if (active) set({ pending: p, dead: d });
    };

    const runDrain = async () => {
      if (draining) return;
      draining = true;
      try {
        const result = await drainRetryQueue(asyncStorageRetryStore, client);
        if (result.deadLettered > 0) {
          console.warn(
            `[sync] ${result.deadLettered} cambio(s) agotaron los reintentos (dead-letter).`,
          );
        }
      } catch (error) {
        console.warn('[sync] drenaje de reintentos falló', error);
      } finally {
        draining = false;
        await refreshCounts();
      }
    };

    const runFullSync = async () => {
      set({ state: 'syncing', message: null });
      await runDrain();
      // HITO 5: el estado ya no es binario ok/offline; se muestra la causa
      // (sesión, RLS, esquema) y su mensaje en vez de ocultarla.
      const outcome = await fullSync();
      set({
        state: outcome.status,
        message: outcome.status === 'ok' ? null : outcome.failure?.message ?? null,
      });
      await refreshCounts();
    };

    // 1) Arranque: drena lo que quedó pendiente de sesiones anteriores.
    void refreshCounts();
    void runDrain();

    // 2) Al recuperar la red: drena y sincroniza.
    const unsub = NetInfo.addEventListener(async (net) => {
      if (!net.isConnected) {
        set({ state: 'offline', message: null });
        await refreshCounts();
        return;
      }
      await runFullSync();
    });

    // 3) Temporizador: reintenta lo que venza sin esperar un evento de red.
    const timer = setInterval(() => {
      void runDrain();
    }, DRAIN_INTERVAL_MS);

    return () => {
      active = false;
      unsub();
      clearInterval(timer);
    };
  }, [set]);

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
