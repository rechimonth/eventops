import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Button, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useAuth } from '../../src/auth/AuthProvider';
import { acceptStatusMessage, parseInviteToken } from '../../src/lib/invitations';
import { acceptEventInvitation } from '../../src/lib/invitationsClient';
import { clearPendingInvite, rememberPendingInvite } from '../../src/lib/pendingInvite';
import { isMockMode } from '../../src/lib/env';

// HITO 33: aceptación de una invitación por token.
//
// El invitado abre `eventops://invite/<token>` (o un enlace https equivalente).
// La tabla `event_invitations` NO es legible por el invitado: la aceptación va
// por el RPC `accept_event_invitation`, que compara el email del JWT con el de
// la invitación. Acá solo se muestra el resultado; no se decide autorización.
export default function AcceptInvite() {
  const params = useLocalSearchParams<{ token?: string }>();
  const router = useRouter();
  const { session } = useAuth();
  const token = parseInviteToken(params.token ?? '');

  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // HITO 34: sin sesión, el guard va a reemplazar esta ruta por el login y el
  // token del enlace se perdería. Se persiste para retomarlo al volver la sesión.
  useEffect(() => {
    if (token && !session) void rememberPendingInvite(token);
  }, [token, session]);

  const accept = async () => {
    if (!token) return;
    setBusy(true);
    setError(null);
    setOutcome(null);
    try {
      const result = await acceptEventInvitation(token);
      setOutcome({ ok: result.ok, message: result.message });
      if (result.ok) void clearPendingInvite();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ flex: 1, justifyContent: 'center', padding: 24 }}>
      <Text style={{ fontSize: 24, fontWeight: '700' }}>Invitación a un evento</Text>

      {!token ? (
        <Text style={{ marginTop: 12, color: '#FF6B6B' }}>
          {acceptStatusMessage('not_found')}
        </Text>
      ) : (
        <View style={{ marginTop: 12 }}>
          {isMockMode() ? (
            <Text style={{ marginBottom: 12, color: '#D29922' }}>
              Modo demo: las invitaciones necesitan Supabase configurado.
            </Text>
          ) : null}

          {!session ? (
            <View>
              <Text style={{ marginBottom: 12 }}>
                Necesitás iniciar sesión con el email al que se envió la invitación.
              </Text>
              <Button
                title="Iniciar sesión"
                onPress={() => router.replace('/(auth)/login' as never)}
              />
              <Text style={{ marginTop: 12, fontSize: 12, color: '#888' }}>
                Después de entrar vas a volver acá para aceptar la invitación.
              </Text>
            </View>
          ) : (
            <View>
              <Button
                title="Aceptar invitación"
                disabled={busy}
                onPress={() => void accept()}
              />
              {busy ? <ActivityIndicator style={{ marginTop: 12 }} /> : null}
              {outcome ? (
                <Text
                  style={{ marginTop: 12, color: outcome.ok ? '#3FB950' : '#FF6B6B' }}
                >
                  {outcome.message}
                </Text>
              ) : null}
              {error ? (
                <Text style={{ marginTop: 12, color: '#FF6B6B' }}>{error}</Text>
              ) : null}
              {outcome?.ok ? (
                <View style={{ marginTop: 12 }}>
                  <Button
                    title="Ir al panel"
                    onPress={() => router.replace('/(organizer)/dashboard' as never)}
                  />
                </View>
              ) : null}
            </View>
          )}
        </View>
      )}
    </View>
  );
}
