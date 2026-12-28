// HITO 92: panel de carga masiva de invitados.
//
// La previsualización es pura (`parseGuestCsv`): muestra cuántos se van a crear
// y qué filas se descartan ANTES de escribir. La importación es local-first: no
// toca la red, así que funciona sin conexión y el sync la empuja después.

import React, { useMemo, useState } from 'react';
import { Button, Text, TextInput, View } from 'react-native';
import { useLiveDB } from '../live/LiveProvider';
import {
  MAX_IMPORT_ROWS,
  formatGuestImportSummary,
  parseGuestCsv,
} from './guestCsv';

const PLACEHOLDER = 'Nombre;Teléfono;Dieta;Mesa\nAna Pérez;+54 9 11 5555-1234;vegetariana;M1';

export function GuestImportPanel() {
  const { importGuests, guests } = useLiveDB();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<number | null>(null);

  const plan = useMemo(
    () =>
      parseGuestCsv(text, {
        existing: guests.map((guest) => ({ fullName: guest.full_name, phone: guest.phone })),
      }),
    [text, guests],
  );

  const runImport = async () => {
    setError(null);
    setDone(null);
    setBusy(true);
    try {
      const count = await importGuests(plan.rows);
      setText('');
      setDone(count);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ marginTop: 12, padding: 8, borderWidth: 1, borderColor: '#30363D' }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>IMPORTAR INVITADOS (CSV)</Text>
      <Text style={{ fontFamily: 'monospace', color: '#8B949E', marginTop: 4 }}>
        Pegá la lista con encabezados (nombre, teléfono, dieta, mesa) o una fila por
        invitado. Se aceptan coma, punto y coma o tabulaciones. Máximo {MAX_IMPORT_ROWS}.
        Los que ya están en la lista del evento se saltean.
      </Text>
      <TextInput
        placeholder={PLACEHOLDER}
        value={text}
        onChangeText={(value) => {
          setText(value);
          setDone(null);
        }}
        multiline
        style={{
          fontFamily: 'monospace',
          borderWidth: 1,
          borderColor: '#30363D',
          padding: 8,
          marginTop: 8,
          minHeight: 96,
          color: '#E6EDF3',
        }}
      />

      {text.trim() !== '' ? (
        <Text style={{ fontFamily: 'monospace', marginTop: 8 }}>
          {formatGuestImportSummary(plan)}
        </Text>
      ) : null}

      {plan.issues.slice(0, 5).map((issue, index) => (
        <Text
          key={`${issue.line}-${issue.code}-${index}`}
          style={{ fontFamily: 'monospace', color: '#D29922', marginTop: 2 }}
        >
          Línea {issue.line}: {issue.code}
          {issue.detail ? ` — ${issue.detail}` : ''}
        </Text>
      ))}
      {plan.issues.length > 5 ? (
        <Text style={{ fontFamily: 'monospace', color: '#D29922', marginTop: 2 }}>
          …y {plan.issues.length - 5} más
        </Text>
      ) : null}

      <View style={{ marginTop: 8 }}>
        <Button
          title={busy ? 'Importando…' : `Importar ${plan.rows.length} invitados`}
          onPress={runImport}
          disabled={busy || plan.rows.length === 0}
        />
      </View>

      {error ? (
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B', marginTop: 4 }}>{error}</Text>
      ) : null}
      {done !== null ? (
        <Text style={{ fontFamily: 'monospace', color: '#3FB950', marginTop: 4 }}>
          {done === 1 ? '1 invitado importado' : `${done} invitados importados`} — guardados
          sin conexión; se sincronizan solos.
        </Text>
      ) : null}
    </View>
  );
}
