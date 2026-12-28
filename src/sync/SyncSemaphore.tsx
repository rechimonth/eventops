import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useSyncUI, SEMAPHORE } from './useSyncUI';
import {
  loadDeadLetters,
  requeueDeadLetters,
  discardDeadLetter,
} from './RetryQueue';
import type { RetryRecord } from './retryDrain';
import { getSharedLoop } from './sharedLoop';
import { readLastSyncAt, formatLastSync } from './lastSync';
import { readConflicts } from './conflicts';
import { clearRejected, readRejected } from './rejectedRows';

// FASE 9/HITO 4: semáforo + NetInfo + drenaje EFECTIVO de la cola de reintentos.
// HITO 26: el bucle vive en un coordinador único por proceso (sharedLoop). El
// componente se monta en el layout y en varias pantallas; si cada montaje
// arrancara su propio bucle habría dos `synchronize()` concurrentes
// (WatermelonDB aborta el segundo) y dos drenajes en paralelo.
// HITO 27: la cuarentena deja de ser solo un número. Se puede revisar y
// reintentar (vuelve a la cola con intentos a cero) o descartar registro a
// registro, de forma explícita.

const monospace = { fontFamily: 'monospace' as const };

export function SyncSemaphore() {
  const { state, pending, dead, message, lastSyncAt, conflicts, rejected } = useSyncUI();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<RetryRecord[]>([]);
  const [busy, setBusy] = useState(false);
  // HITO 85: detalle de las fusiones del último pull (tabla · id · columnas).
  const [showConflicts, setShowConflicts] = useState(false);
  // HITO 86: detalle de los cambios que el servidor rechazó para siempre.
  const [showRejected, setShowRejected] = useState(false);
  // HITO 84: `now` sólo para que "hace N min" envejezca sin esperar a que cambie
  // el estado del sync. 30 s es suficiente y barato.
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => getSharedLoop().acquire(), []);

  // HITO 84: al montar se recupera el último pull exitoso persistido (sobrevive
  // al cierre de la app). No pisa uno más nuevo que ya esté en memoria.
  useEffect(() => {
    let alive = true;
    void readLastSyncAt().then((ms) => {
      if (!alive || ms === null) return;
      if (useSyncUI.getState().lastSyncAt === null) {
        useSyncUI.getState().set({ lastSyncAt: ms });
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30 * 1000);
    return () => clearInterval(timer);
  }, []);

  // HITO 85: al montar se recupera el último resumen de conflictos persistido,
  // para que no desaparezca al reabrir la app (sólo si no hay uno más nuevo ya).
  useEffect(() => {
    let alive = true;
    void readConflicts().then((summary) => {
      if (!alive || summary === null) return;
      if (useSyncUI.getState().conflicts === null) {
        useSyncUI.getState().set({ conflicts: summary });
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  // HITO 86: idem para los cambios rechazados por el servidor. Si sobreviven al
  // cierre, el organizador sigue viendo que hay trabajo que no se guardó.
  useEffect(() => {
    let alive = true;
    void readRejected().then((summary) => {
      if (!alive || summary === null) return;
      if (useSyncUI.getState().rejected === null) {
        useSyncUI.getState().set({ rejected: summary });
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  // HITO 86: reintentar los rechazados. Se olvida el registro persistido y se
  // fuerza un ciclo: las filas siguen sucias en la base local, así que el push
  // las vuelve a intentar (si el usuario ya las corrigió, suben y el aviso
  // desaparece solo).
  const retryRejected = async () => {
    if (busy || state === 'syncing') return;
    setBusy(true);
    try {
      await clearRejected();
      useSyncUI.getState().set({ rejected: null });
      await getSharedLoop().syncNow();
    } finally {
      setBusy(false);
    }
  };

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

  // HITO 84: forzar un pull completo sin esperar el temporizador de 5 min.
  // `syncNow()` ya deduplica contra la corrida en vuelo, así que el doble toque
  // no dispara dos `synchronize()`.
  const manualSync = () => {
    if (state === 'syncing') return;
    void getSharedLoop().syncNow();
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

      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <Text
          style={[monospace, { color: '#444' }]}
          accessibilityLabel={`Última sincronización: ${formatLastSync(lastSyncAt, now)}`}
        >
          Última: {formatLastSync(lastSyncAt, now)}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Sincronizar ahora"
          accessibilityState={{ disabled: state === 'syncing' }}
          disabled={state === 'syncing'}
          onPress={manualSync}
        >
          <Text style={[monospace, { color: state === 'syncing' ? '#888' : '#1F6FEB' }]}>
            {state === 'syncing' ? 'Sincronizando…' : 'Sincronizar ahora'}
          </Text>
        </Pressable>
      </View>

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

      {conflicts && conflicts.total > 0 ? (
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Ver ${conflicts.total} conflictos resueltos`}
            onPress={() => setShowConflicts((v) => !v)}
          >
            <Text style={[monospace, { color: '#8250DF' }]}>
              🔀 {conflicts.total}{' '}
              {conflicts.total === 1 ? 'conflicto resuelto' : 'conflictos resueltos'} ·{' '}
              {showConflicts ? 'ocultar' : 'ver'}
            </Text>
          </Pressable>
          {showConflicts ? (
            <View style={{ paddingVertical: 4 }}>
              {conflicts.items.map((c, i) => (
                <Text key={`${c.table}-${c.id}-${i}`} numberOfLines={1} style={[monospace]}>
                  {c.table} · {c.id.slice(0, 8)} · {c.columns.join(', ')}
                </Text>
              ))}
              {conflicts.total > conflicts.items.length ? (
                <Text style={[monospace, { color: '#666' }]}>
                  y {conflicts.total - conflicts.items.length} más…
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {rejected && rejected.total > 0 ? (
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Ver ${rejected.total} cambios rechazados por el servidor`}
            onPress={() => setShowRejected((v) => !v)}
          >
            <Text style={[monospace, { color: '#D1242F' }]}>
              ⛔ {rejected.total}{' '}
              {rejected.total === 1 ? 'cambio rechazado' : 'cambios rechazados'} ·{' '}
              {showRejected ? 'ocultar' : 'ver'}
            </Text>
          </Pressable>
          {showRejected ? (
            <View style={{ paddingVertical: 4 }}>
              {rejected.items.map((r, i) => (
                <Text key={`${r.table}-${r.id}-${i}`} numberOfLines={2} style={[monospace]}>
                  {r.table} · {r.id.slice(0, 8)} · {r.kind}
                  {r.code ? ` ${r.code}` : ''} · {r.message.slice(0, 80)}
                </Text>
              ))}
              {rejected.total > rejected.items.length ? (
                <Text style={[monospace, { color: '#666' }]}>
                  y {rejected.total - rejected.items.length} más…
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Reintentar los cambios rechazados"
                disabled={busy || state === 'syncing'}
                onPress={() => void retryRejected()}
              >
                <Text style={[monospace, { color: '#1F6FEB', marginTop: 4 }]}>
                  Reintentar rechazados
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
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
                {rec.payloadLocked ? ' · cifrado ilegible' : ''}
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
