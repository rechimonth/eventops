import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Button,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import {
  loadInvitation,
  submitRsvp,
  type Invitation,
  type RsvpAnswer,
  type RsvpDeps,
  type RsvpResult,
} from '../../src/lib/rsvpClient';
import {
  invitationDisplay,
  outcomeDisplay,
  type RsvpOutcomeDisplay,
} from '../../src/live/rsvpScreen';

// HITO 63: pantalla pública de RSVP. Se abre sin sesión con el enlace que trae
// el slug (`eventops://rsvp/<slug>`); la capability viaja en la URL y no hay
// JWT. Solo muestra los campos de la lista blanca que devuelve la RPC.
const API_BASE = process.env.EXPO_PUBLIC_API_URL ?? process.env.EXPO_PUBLIC_AI_API ?? '';

export const rsvpDeps = (): RsvpDeps => ({
  apiBase: API_BASE,
  fetch: (url, init) => fetch(url, init),
});

type Phase =
  | { kind: 'loading' }
  | { kind: 'ready'; result: RsvpResult<Invitation> }
  | { kind: 'submitting'; result: RsvpResult<Invitation> };

export default function PublicRsvp() {
  const params = useLocalSearchParams<{ slug?: string }>();
  const slug = typeof params.slug === 'string' ? params.slug : '';

  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [dietary, setDietary] = useState('');
  const [outcome, setOutcome] = useState<RsvpOutcomeDisplay | null>(null);

  const load = useCallback(async () => {
    setPhase({ kind: 'loading' });
    const result = await loadInvitation(rsvpDeps(), slug);
    setPhase({ kind: 'ready', result });
  }, [slug]);

  useEffect(() => {
    void load();
  }, [load]);

  const answer = async (status: RsvpAnswer) => {
    if (phase.kind !== 'ready') return;
    const loaded = phase.result;
    setOutcome(null);
    setPhase({ kind: 'submitting', result: loaded });
    const result = await submitRsvp(rsvpDeps(), { slug, status, dietary });
    setOutcome(outcomeDisplay(result));
    // El backend ya guardó la respuesta: se refleja sin volver a pedirla.
    if (result.ok && loaded.ok) {
      setPhase({ kind: 'ready', result: { ok: true, data: { ...loaded.data, rsvpStatus: status } } });
    } else {
      setPhase({ kind: 'ready', result: loaded });
    }
  };

  const display = phase.kind === 'loading' ? null : invitationDisplay(phase.result);
  const busy = phase.kind === 'submitting';

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24 }}>
      <Text style={{ fontSize: 22, fontWeight: '700', marginBottom: 12 }}>
        {display?.title ?? 'Tu invitación'}
      </Text>

      {phase.kind === 'loading' ? <ActivityIndicator /> : null}

      {display?.tone === 'error' ? (
        <View>
          <Text style={{ color: '#FF6B6B', marginBottom: 12 }}>{display.lines.join('\n')}</Text>
          <Button title="Reintentar" onPress={() => void load()} />
        </View>
      ) : null}

      {display?.tone === 'ok' ? (
        <View>
          {display.lines.map((line, i) => (
            <Text
              key={`${i}-${line}`}
              style={{ marginBottom: 6, fontWeight: i === 0 ? '700' : '400' }}
            >
              {line}
            </Text>
          ))}

          <Text style={{ marginTop: 16, marginBottom: 6 }}>Alergias o dieta (opcional)</Text>
          <TextInput
            value={dietary}
            onChangeText={setDietary}
            placeholder="Ej.: celíaco, vegetariano"
            maxLength={200}
            editable={!busy}
            style={{
              borderWidth: 1,
              borderColor: '#ccc',
              borderRadius: 6,
              paddingHorizontal: 10,
              paddingVertical: 8,
              marginBottom: 16,
            }}
          />

          <Button title="Voy a asistir 🙌" disabled={busy} onPress={() => void answer('confirmed')} />
          <View style={{ height: 8 }} />
          <Button title="No voy a poder 😢" disabled={busy} onPress={() => void answer('declined')} />
          {busy ? <ActivityIndicator style={{ marginTop: 12 }} /> : null}

          {outcome ? (
            <Text
              style={{ marginTop: 16, color: outcome.tone === 'ok' ? '#3FB950' : '#FF6B6B' }}
            >
              {outcome.message}
            </Text>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}
