import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Redirect, useLocalSearchParams } from 'expo-router';
import {
  INCOMING_INVITE_TEXT,
  inviteRouteForSlug,
  resolveIncomingInvite,
} from '../src/live/appLinks';

// HITO 66: ruta catch-all. Un Universal/App Link abre la app con la URL web de
// la invitación (`https://<host>/<landing>/<slug>`), que no coincide con ninguna
// ruta interna; acá se traduce a `/rsvp/<slug>`. Si no es una invitación, se
// explica en vez de dejar una pantalla vacía.
//
// El acceso literal a `process.env.EXPO_PUBLIC_INVITE_BASE_URL` es obligatorio:
// Expo lo sustituye en build time, `process.env[clave]` no.
const INVITE_BASE = process.env.EXPO_PUBLIC_INVITE_BASE_URL;

export default function UnmatchedRoute() {
  const params = useLocalSearchParams<{ rest?: string | string[] }>();
  const segments = Array.isArray(params.rest) ? params.rest : params.rest ? [params.rest] : [];
  const incoming = resolveIncomingInvite({ url: `/${segments.join('/')}`, base: INVITE_BASE });
  const target = incoming.ok ? inviteRouteForSlug(incoming.slug) : null;

  if (target) return <Redirect href={target} />;

  const message = incoming.ok ? INCOMING_INVITE_TEXT.not_an_invite : INCOMING_INVITE_TEXT[incoming.reason];

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Enlace no disponible</Text>
      <Text style={styles.body}>{message}</Text>
      <Text style={styles.hint}>Pedile al organizador que te reenvíe la invitación.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  title: { fontSize: 20, fontWeight: '700', marginBottom: 8, textAlign: 'center' },
  body: { fontSize: 15, textAlign: 'center', marginBottom: 12 },
  hint: { fontSize: 13, opacity: 0.7, textAlign: 'center' },
});
