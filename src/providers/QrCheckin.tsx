import React, { useRef, useState } from 'react';
import { View, Text, TextInput, Button } from 'react-native';
import { database } from '../db/database';
import * as repo from '../db/repository';
import { supabase } from '../lib/supabase';
import { describeCheckIn, normalizeQrToken, type CheckInDisplay } from '../logistics/checkin';
import { QrScannerView } from './QrScannerView';

// Gestor de Accesos: cada proveedor tiene qr_token. Al escanear/teclear el
// token se avanza el estado de despacho. Escribe en WatermelonDB (offline-first)
// y el syncEngine lo empuja: antes iba directo a Supabase, así que sin red el
// check-in de la puerta fallaba y el cambio no llevaba sello LWW.
async function currentWriter(): Promise<string | undefined> {
  const { data } = await supabase.auth.getSession();
  return data.session?.user?.id ?? undefined;
}

export function QrCheckin({ eventId }: { eventId: string }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [msg, setMsg] = useState<CheckInDisplay | null>(null);
  const busyRef = useRef(false);

  // Un ref, no solo el estado: dos escaneos seguidos en el mismo frame no deben
  // adelantar dos estados del proveedor.
  const advanceToken = async (raw: string) => {
    const value = normalizeQrToken(raw);
    if (busyRef.current || !value) return;
    busyRef.current = true;
    setBusy(true);
    setMsg(null);
    try {
      const outcome = await repo.checkInProviderByQr(database, eventId, value, await currentWriter());
      setMsg(describeCheckIn(outcome));
    } catch (e: unknown) {
      setMsg({ tone: 'error', text: `Error local: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const color = msg?.tone === 'ok' ? '#4ADE80' : msg?.tone === 'warn' ? '#F0B429' : '#FF6B6B';

  return (
    <View style={{ paddingVertical: 8 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>CHECK-IN PROVEEDOR (QR)</Text>
      <Button
        title={scanning ? 'Cerrar cámara' : 'Escanear QR'}
        onPress={() => setScanning((v) => !v)}
      />
      {scanning ? (
        <QrScannerView
          active={!busy}
          onScan={(scanned) => {
            setToken(scanned);
            void advanceToken(scanned);
          }}
          onClose={() => setScanning(false)}
        />
      ) : null}
      <TextInput
        placeholder="Token del QR"
        value={token}
        onChangeText={setToken}
        autoCapitalize="none"
        autoCorrect={false}
        style={{ borderWidth: 1, borderColor: '#334', padding: 8, marginVertical: 6, color: '#E6EDF3' }}
      />
      <Button
        title={busy ? 'Avanzando…' : 'Check-in / avanzar estado'}
        onPress={() => void advanceToken(token)}
        disabled={busy || normalizeQrToken(token) === ''}
      />
      {msg ? <Text style={{ color, fontFamily: 'monospace' }}>{msg.text}</Text> : null}
    </View>
  );
}
