import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Button, ScrollView, Text, TextInput, View, Pressable } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { isValidInviteSlug } from '../../src/lib/inviteSlug';
import { PublicRsvpError, submitPublicRsvp, type PublicRsvpStatus } from '../../src/lib/publicRsvp';

const colors = {
  background: '#FFF9F5',
  card: '#FFFFFF',
  text: '#3D2C2C',
  muted: '#756767',
  accent: '#7E5B6B',
  success: '#26734D',
  danger: '#A33A3A',
  border: '#E8DADD',
};

export default function PublicRsvpScreen() {
  const params = useLocalSearchParams<{ slug?: string | string[] }>();
  const slug = useMemo(() => Array.isArray(params.slug) ? params.slug[0] : params.slug ?? '', [params.slug]);
  const validSlug = isValidInviteSlug(slug);
  const [status, setStatus] = useState<PublicRsvpStatus>('confirmed');
  const [dietary, setDietary] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PublicRsvpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!validSlug || busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      await submitPublicRsvp({ slug, status, dietary });
      setResult(status);
    } catch (cause) {
      setError(cause instanceof PublicRsvpError ? cause.message : 'No pudimos registrar tu respuesta.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 22 }}
      keyboardShouldPersistTaps="handled"
    >
      <View style={{
        backgroundColor: colors.card,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: colors.border,
        padding: 24,
        shadowColor: '#3D2C2C',
        shadowOpacity: 0.08,
        shadowRadius: 16,
        elevation: 2,
      }}>
        <Text style={{ color: colors.accent, fontSize: 12, fontWeight: '700', letterSpacing: 2 }}>
          EVENTOPS · INVITACIÓN
        </Text>
        <Text style={{ color: colors.text, fontSize: 28, fontWeight: '700', marginTop: 12 }}>
          Confirmar asistencia
        </Text>
        <Text style={{ color: colors.muted, lineHeight: 22, marginTop: 8 }}>
          Nos encantaría saber si vas a acompañarnos. Tu respuesta se envía de forma segura al organizador.
        </Text>

        {!validSlug ? (
          <Text accessibilityRole="alert" style={{ color: colors.danger, marginTop: 20 }}>
            El enlace no es válido o está incompleto. Pedile al organizador que te comparta una nueva invitación.
          </Text>
        ) : result ? (
          <View accessibilityRole="summary" style={{ marginTop: 22 }}>
            <Text style={{ color: colors.success, fontSize: 22, fontWeight: '700' }}>
              {result === 'confirmed' ? '¡Te esperamos!' : 'Gracias por avisarnos'}
            </Text>
            <Text style={{ color: colors.text, lineHeight: 22, marginTop: 8 }}>
              {result === 'confirmed'
                ? 'Tu asistencia quedó confirmada.'
                : 'Registramos que no vas a poder asistir.'}
            </Text>
            <Text style={{ color: colors.muted, fontSize: 12, marginTop: 12 }}>
              Ya podés cerrar esta página.
            </Text>
          </View>
        ) : (
          <View style={{ marginTop: 22 }}>
            <Text style={{ color: colors.text, fontWeight: '700', marginBottom: 10 }}>¿Vas a asistir?</Text>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Pressable
                accessibilityRole="radio"
                accessibilityState={{ checked: status === 'confirmed' }}
                onPress={() => setStatus('confirmed')}
                disabled={busy}
                style={{
                  flex: 1,
                  padding: 14,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: status === 'confirmed' ? colors.accent : colors.border,
                  backgroundColor: status === 'confirmed' ? '#F4E9ED' : '#FFFFFF',
                }}
              >
                <Text style={{ textAlign: 'center', color: colors.text, fontWeight: '700' }}>Sí, voy</Text>
              </Pressable>
              <Pressable
                accessibilityRole="radio"
                accessibilityState={{ checked: status === 'declined' }}
                onPress={() => setStatus('declined')}
                disabled={busy}
                style={{
                  flex: 1,
                  padding: 14,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: status === 'declined' ? colors.accent : colors.border,
                  backgroundColor: status === 'declined' ? '#F4E9ED' : '#FFFFFF',
                }}
              >
                <Text style={{ textAlign: 'center', color: colors.text, fontWeight: '700' }}>No puedo</Text>
              </Pressable>
            </View>
            <Text style={{ color: colors.text, fontWeight: '700', marginTop: 18, marginBottom: 8 }}>
              Alergias o preferencias alimentarias (opcional)
            </Text>
            <TextInput
              value={dietary}
              onChangeText={setDietary}
              editable={!busy}
              maxLength={200}
              multiline
              placeholder="Ej.: vegetariano, celiaquía, alergia a frutos secos…"
              placeholderTextColor="#9A8A8A"
              accessibilityLabel="Alergias o preferencias alimentarias"
              style={{
                minHeight: 88,
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: 10,
                padding: 12,
                color: colors.text,
                textAlignVertical: 'top',
              }}
            />
            <Button
              title={busy ? 'Enviando…' : 'Enviar respuesta'}
              onPress={() => void submit()}
              disabled={busy}
              color={colors.accent}
            />
            {busy ? <ActivityIndicator color={colors.accent} style={{ marginTop: 12 }} /> : null}
            {error ? (
              <View accessibilityRole="alert" style={{ marginTop: 14 }}>
                <Text style={{ color: colors.danger }}>{error}</Text>
                <Text style={{ color: colors.muted, fontSize: 12, marginTop: 4 }}>
                  Tu respuesta no se considera registrada hasta que veas la confirmación.
                </Text>
              </View>
            ) : null}
            <Text style={{ color: colors.muted, fontSize: 11, lineHeight: 16, marginTop: 16 }}>
              La respuesta se envía mediante un enlace personal. No necesitás crear una cuenta ni instalar EventOps.
            </Text>
          </View>
        )}
      </View>
    </ScrollView>
  );
}
