import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Button,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { isValidInviteSlug } from '../../src/lib/inviteSlug';
import {
  fetchPublicInvitation,
  PublicRsvpError,
  submitPublicRsvp,
  type PublicInvitation,
  type PublicRsvpStatus,
} from '../../src/lib/publicRsvp';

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

function formatEventDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Fecha a confirmar';
  return date.toLocaleDateString('es-AR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'America/Argentina/Buenos_Aires',
  });
}

function InvitationDetails({ invitation }: { invitation: PublicInvitation }) {
  return (
    <View
      style={{
        marginTop: 18,
        padding: 16,
        borderRadius: 14,
        backgroundColor: '#FFF9F5',
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      <Text style={{ color: colors.accent, fontSize: 11, fontWeight: '700', letterSpacing: 1.5 }}>
        INVITACIÓN PERSONAL
      </Text>
      <Text style={{ color: colors.text, fontSize: 22, fontWeight: '700', marginTop: 8 }}>
        {invitation.eventName}
      </Text>
      <Text style={{ color: colors.muted, marginTop: 4 }}>
        Invitación para {invitation.guestName}
      </Text>
      <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 14 }} />
      <Text style={{ color: colors.text, fontWeight: '700' }}>Fecha y horario</Text>
      <Text style={{ color: colors.muted, marginTop: 4 }}>
        {formatEventDate(invitation.eventDate)}
      </Text>
      {invitation.venue ? (
        <View style={{ marginTop: 12 }}>
          <Text style={{ color: colors.text, fontWeight: '700' }}>Lugar</Text>
          <Text style={{ color: colors.muted, marginTop: 4 }}>{invitation.venue}</Text>
        </View>
      ) : null}
      {invitation.tableId ? (
        <View style={{ marginTop: 12 }}>
          <Text style={{ color: colors.text, fontWeight: '700' }}>Tu mesa</Text>
          <Text style={{ color: colors.muted, marginTop: 4 }}>{invitation.tableId}</Text>
        </View>
      ) : null}
      {invitation.rsvpStatus !== 'pending' ? (
        <View style={{ marginTop: 12 }}>
          <Text style={{ color: colors.text, fontWeight: '700' }}>Tu respuesta actual</Text>
          <Text style={{ color: colors.muted, marginTop: 4 }}>
            {invitation.rsvpStatus === 'confirmed' ? 'Asistencia confirmada' : 'Avisaste que no podés asistir'}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export default function PublicRsvpScreen() {
  const params = useLocalSearchParams<{ slug?: string | string[] }>();
  const slug = useMemo(
    () => Array.isArray(params.slug) ? params.slug[0] : params.slug ?? '',
    [params.slug],
  );
  const validSlug = isValidInviteSlug(slug);
  const [invitation, setInvitation] = useState<PublicInvitation | null>(null);
  const [loadingInvitation, setLoadingInvitation] = useState(true);
  const [invitationError, setInvitationError] = useState<string | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [status, setStatus] = useState<PublicRsvpStatus>('confirmed');
  const [dietary, setDietary] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PublicRsvpStatus | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!validSlug) {
      setInvitation(null);
      setLoadingInvitation(false);
      setInvitationError(null);
      return () => { active = false; };
    }

    setLoadingInvitation(true);
    setInvitationError(null);
    setInvitation(null);
    setResult(null);
    setSubmitError(null);

    void fetchPublicInvitation(slug)
      .then((value) => {
        if (!active) return;
        setInvitation(value);
        setStatus(value.rsvpStatus === 'declined' ? 'declined' : 'confirmed');
      })
      .catch((cause) => {
        if (!active) return;
        setInvitationError(
          cause instanceof PublicRsvpError
            ? cause.message
            : 'No pudimos cargar los datos de esta invitación.',
        );
      })
      .finally(() => {
        if (active) setLoadingInvitation(false);
      });

    return () => { active = false; };
  }, [slug, validSlug, reloadVersion]);

  const submit = async () => {
    if (!validSlug || !invitation || busy) return;
    setBusy(true);
    setSubmitError(null);
    setResult(null);
    try {
      await submitPublicRsvp({ slug, status, dietary });
      setResult(status);
      setInvitation((previous) => previous ? { ...previous, rsvpStatus: status } : previous);
    } catch (cause) {
      setSubmitError(
        cause instanceof PublicRsvpError
          ? cause.message
          : 'No pudimos registrar tu respuesta.',
      );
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
          Nos encantaría saber si vas a acompañarnos. No necesitás crear una cuenta ni instalar EventOps.
        </Text>

        {!validSlug ? (
          <Text accessibilityRole="alert" style={{ color: colors.danger, marginTop: 20 }}>
            El enlace no es válido o está incompleto. Pedile al organizador que te comparta una nueva invitación.
          </Text>
        ) : loadingInvitation ? (
          <View style={{ alignItems: 'center', paddingVertical: 28 }}>
            <ActivityIndicator color={colors.accent} />
            <Text style={{ color: colors.muted, marginTop: 12 }}>Cargando tu invitación…</Text>
          </View>
        ) : invitationError ? (
          <View accessibilityRole="alert" style={{ marginTop: 20 }}>
            <Text style={{ color: colors.danger }}>{invitationError}</Text>
            <View style={{ marginTop: 12 }}>
              <Button title="Volver a intentar" onPress={() => setReloadVersion((value) => value + 1)} color={colors.accent} />
            </View>
          </View>
        ) : invitation ? (
          <>
            <InvitationDetails invitation={invitation} />

            {result ? (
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
                  Tu respuesta quedó registrada. Ya podés cerrar esta página.
                </Text>
              </View>
            ) : (
              <View style={{ marginTop: 22 }}>
                <Text style={{ color: colors.text, fontWeight: '700', marginBottom: 10 }}>
                  ¿Vas a asistir?
                </Text>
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
                  title={busy ? 'Enviando…' : invitation.rsvpStatus === 'pending' ? 'Enviar respuesta' : 'Actualizar respuesta'}
                  onPress={() => void submit()}
                  disabled={busy}
                  color={colors.accent}
                />
                {busy ? <ActivityIndicator color={colors.accent} style={{ marginTop: 12 }} /> : null}
                {submitError ? (
                  <View accessibilityRole="alert" style={{ marginTop: 14 }}>
                    <Text style={{ color: colors.danger }}>{submitError}</Text>
                    <Text style={{ color: colors.muted, fontSize: 12, marginTop: 4 }}>
                      Tu respuesta no se considera registrada hasta que veas la confirmación.
                    </Text>
                  </View>
                ) : null}
              </View>
            )}
          </>
        ) : null}
      </View>
    </ScrollView>
  );
}
