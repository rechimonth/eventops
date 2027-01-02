import React, { useEffect, useState } from 'react';
import { View, Text, TextInput, Button } from 'react-native';
import { useRouter } from 'expo-router';
import { supabase } from '../../src/lib/supabase';
import { isMockMode } from '../../src/lib/env';
import { consumeLogoutReport, type LogoutDrainReport } from '../../src/auth/logoutReport';
import { readDeviceUserId } from '../../src/auth/deviceIdentity';
import { useAuth } from '../../src/auth/AuthProvider';

const monospace = { fontFamily: 'monospace' as const };

// Login: Supabase Auth (email). En modo mock, entrada directa demo.
// HITO 48: si la sesión anterior intentó drenar trabajo pendiente, se informa
// acá una sola vez qué pasó con esos cambios.
export default function Login() {
  const router = useRouter();
  const { isolationNotice, dismissIsolationNotice } = useAuth();
  const [email, setEmail] = useState('');
  const [err, setErr] = useState('');
  const [drain, setDrain] = useState<LogoutDrainReport | null>(null);

  useEffect(() => {
    let alive = true;
    // HITO 112: el reporte cuenta cambios de una persona; sólo se muestra si el
    // dispositivo sigue siendo suyo. Si no, `consumeLogoutReport` lo descarta.
    void readDeviceUserId()
      .then((deviceUserId) => consumeLogoutReport({ deviceUserId }))
      .then((report) => {
        if (alive && report) setDrain(report);
      });
    return () => {
      alive = false;
    };
  }, []);

  const signIn = async () => {
    setErr('');
    const { error } = await supabase.auth.signInWithOtp({ email });
    if (error) setErr(error.message);
    else router.replace('/(organizer)/dashboard' as any);
  };

  return (
    <View style={{ flex: 1, justifyContent: 'center', padding: 24 }}>
      {isolationNotice ? (
        <View
          style={{
            borderWidth: 1,
            borderColor: '#C62828',
            padding: 12,
            marginBottom: 16,
          }}
        >
          <Text style={[monospace, { fontWeight: '700', color: '#C62828' }]}>
            {isolationNotice.title}
          </Text>
          {isolationNotice.lines.map((line, index) => (
            <Text key={index} style={monospace}>
              · {line}
            </Text>
          ))}
          <Button title="Entendido" onPress={dismissIsolationNotice} />
        </View>
      ) : null}
      {drain ? (
        <View
          style={{
            borderWidth: 1,
            borderColor: drain.tone === 'ok' ? '#2E7D32' : '#F0B429',
            padding: 12,
            marginBottom: 16,
          }}
        >
          <Text
            style={[
              monospace,
              { fontWeight: '700', color: drain.tone === 'ok' ? '#2E7D32' : '#F0B429' },
            ]}
          >
            {drain.tone === 'ok' ? 'Último cierre' : 'Último cierre con pendientes'}
          </Text>
          {drain.lines.map((line, index) => (
            <Text key={index} style={monospace}>
              · {line}
            </Text>
          ))}
          <Button title="Entendido" onPress={() => setDrain(null)} />
        </View>
      ) : null}
      <Text style={{ fontSize: 24, fontWeight: '700' }}>EventOps</Text>
      {isMockMode() ? (
        <Button title="Entrar en modo demo (sin backend)" onPress={() => router.replace('/(organizer)/dashboard' as any)} />
      ) : (
        <View>
          <TextInput placeholder="tu@email.com" value={email} onChangeText={setEmail} autoCapitalize="none" style={{ borderWidth: 1, padding: 10, marginVertical: 12 }} />
          <Button title="Enviar link mágico" onPress={signIn} />
          {err ? <Text>{err}</Text> : null}
        </View>
      )}
      <View style={{ marginTop: 16 }}>
        <Button title="Soy invitado → Kiosk" onPress={() => router.replace('/(guest)/kiosk' as any)} />
      </View>
    </View>
  );
}
