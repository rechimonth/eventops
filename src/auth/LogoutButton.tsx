// HITO 45: botón de cierre de sesión con aviso de cambios sin subir.
//
// Toda la decisión vive en `./logoutGuard` (puro y testeado). El componente solo
// muestra el resumen y pide confirmación explícita cuando hay trabajo local sin
// enviar. Si el `signOut` falla, el error se muestra: no se finge que salió.

import React, { useState } from 'react';
import { Button, Text, View } from 'react-native';
import {
  defaultLogoutDeps,
  signOutWithGuard,
  type UnsyncedSummary,
} from './logoutGuard';

const monospace = { fontFamily: 'monospace' as const };

export function LogoutButton() {
  const [summary, setSummary] = useState<UnsyncedSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (confirmed: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await signOutWithGuard(defaultLogoutDeps(), { confirmed });
      if (outcome.status === 'blocked') {
        setSummary(outcome.summary);
      } else if (outcome.status === 'sign-out-failed') {
        setError(
          outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
        );
      } else {
        setSummary(null);
      }
    } finally {
      setBusy(false);
    }
  };

  if (summary && summary.hasUnsynced) {
    return (
      <View style={{ paddingVertical: 8 }}>
        <Text style={[monospace, { color: '#F0B429', fontWeight: '700' }]}>
          ⚠️ Hay trabajo sin subir
        </Text>
        {summary.lines.map((line, index) => (
          <Text key={index} style={[monospace, { color: '#F0B429' }]}>
            · {line}
          </Text>
        ))}
        <Text style={[monospace, { marginTop: 4 }]}>
          Si salís ahora y otra persona inicia sesión en este dispositivo, esos cambios se
          pierden. Volver a entrar con la misma cuenta los conserva.
        </Text>
        {error ? (
          <Text style={[monospace, { color: '#FF6B6B' }]}>No se pudo cerrar sesión: {error}</Text>
        ) : null}
        <View style={{ flexDirection: 'row', marginTop: 6 }}>
          <Button
            title={busy ? 'Saliendo…' : 'Cerrar sesión igual'}
            onPress={() => void run(true)}
            disabled={busy}
          />
          <View style={{ width: 8 }} />
          <Button title="Cancelar" onPress={() => setSummary(null)} disabled={busy} />
        </View>
      </View>
    );
  }

  return (
    <View style={{ paddingVertical: 8 }}>
      <Button
        title={busy ? 'Verificando…' : 'Cerrar sesión'}
        onPress={() => void run(false)}
        disabled={busy}
      />
      {error ? (
        <Text style={[monospace, { color: '#FF6B6B' }]}>No se pudo cerrar sesión: {error}</Text>
      ) : null}
    </View>
  );
}
