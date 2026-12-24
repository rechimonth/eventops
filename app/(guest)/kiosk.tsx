import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Button,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { isMockMode } from '../../src/lib/env';
import { MockProvider, useMockDB } from '../../src/mocks/MockProvider';
import { LiveProvider, useLiveDB } from '../../src/live/LiveProvider';
import {
  canConfirmKioskRsvp,
  filterKioskGuests,
  summarizeKioskGuests,
  type KioskRsvpFilter,
} from '../../src/guest/kiosk';

const palette = {
  background: '#0B1220',
  panel: '#111C2E',
  border: '#29384C',
  text: '#E6EDF3',
  muted: '#9AA4B2',
  accent: '#8AB4F8',
  success: '#3FB950',
  warning: '#D29922',
  danger: '#F85149',
};

function KioskMock() {
  const { guests, confirmRsvp } = useMockDB();
  return (
    <ScrollView style={{ flex: 1, backgroundColor: palette.background, padding: 16 }}>
      <Text style={{ color: palette.text, fontWeight: '700', fontSize: 22 }}>KIOSK · DEMO LOCAL</Text>
      <Text style={{ color: palette.muted, marginTop: 6 }}>Los datos de esta vista son simulados y no se sincronizan.</Text>
      {guests.map((guest) => (
        <View key={guest.id} style={{ paddingVertical: 12, borderBottomWidth: 1, borderColor: palette.border }}>
          <Text style={{ color: palette.text, fontWeight: '700' }}>
            {guest.full_name} {guest.tableId ? `· Mesa ${guest.tableId}` : '· mesa a asignar'}
          </Text>
          {guest.dietary ? <Text style={{ color: palette.muted, marginTop: 4 }}>Dieta: {guest.dietary}</Text> : null}
          {guest.rsvp_status === 'pending'
            ? <Button title="Confirmar asistencia" onPress={() => confirmRsvp(guest.id)} />
            : <Text style={{ color: palette.muted, marginTop: 6 }}>
                {guest.rsvp_status === 'confirmed' ? 'Confirmado' : 'No asiste'}
              </Text>}
        </View>
      ))}
    </ScrollView>
  );
}

function KioskLive() {
  const {
    eventId,
    eventRole,
    roleLoading,
    storageReady,
    storageError,
    events,
    guests,
    loading,
    error,
    confirmRsvp,
  } = useLiveDB();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<KioskRsvpFilter>('all');
  const [busyGuest, setBusyGuest] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const event = events.find((item) => item.id === eventId) ?? null;

  const kioskGuests = useMemo(
    () => guests.map((guest) => ({
      id: guest.id,
      name: guest.full_name,
      tableId: guest.tableId ?? null,
      dietary: guest.dietary ?? null,
      rsvpStatus: guest.rsvp_status,
    })),
    [guests],
  );
  const visibleGuests = useMemo(
    () => filterKioskGuests(kioskGuests, query, filter),
    [kioskGuests, query, filter],
  );
  const counts = useMemo(() => summarizeKioskGuests(kioskGuests), [kioskGuests]);
  const canConfirm = canConfirmKioskRsvp(eventRole);

  const handleConfirm = async (guestId: string) => {
    if (!canConfirm || busyGuest) return;
    setBusyGuest(guestId);
    setActionError(null);
    try {
      await confirmRsvp(guestId);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'No se pudo confirmar la asistencia.');
    } finally {
      setBusyGuest(null);
    }
  };

  if (!storageReady || loading || roleLoading) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: palette.background }}>
        <ActivityIndicator color={palette.accent} />
        <Text style={{ color: palette.muted, marginTop: 12 }}>Cargando kiosk live…</Text>
      </View>
    );
  }

  if (storageError || error) {
    return (
      <View style={{ flex: 1, padding: 20, justifyContent: 'center', backgroundColor: palette.background }}>
        <Text accessibilityRole="alert" style={{ color: palette.danger, fontWeight: '700' }}>
          No se pudo abrir el kiosk
        </Text>
        <Text style={{ color: palette.muted, marginTop: 8 }}>
          {storageError ?? error}
        </Text>
      </View>
    );
  }

  if (!eventId || !event) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', padding: 20, backgroundColor: palette.background }}>
        <Text style={{ color: palette.text, fontSize: 20, fontWeight: '700' }}>No hay un evento activo</Text>
        <Text style={{ color: palette.muted, marginTop: 8 }}>
          Seleccioná un evento desde el panel del organizador e ingresá nuevamente al kiosk.
        </Text>
      </View>
    );
  }

  if (!eventRole) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', padding: 20, backgroundColor: palette.background }}>
        <Text style={{ color: palette.text, fontSize: 20, fontWeight: '700' }}>Acceso restringido</Text>
        <Text style={{ color: palette.muted, marginTop: 8 }}>
          El kiosk live requiere una sesión de un integrante autorizado de este evento. Los enlaces RSVP individuales siguen disponibles sin iniciar sesión.
        </Text>
      </View>
    );
  }

  const dateLabel = Number.isNaN(event.eventDate.getTime())
    ? 'Fecha a confirmar'
    : event.eventDate.toLocaleString('es-AR', { dateStyle: 'full', timeStyle: 'short' });

  const filterOptions: { value: KioskRsvpFilter; label: string }[] = [
    { value: 'all', label: `Todos ${counts.total}` },
    { value: 'pending', label: `Pendientes ${counts.pending}` },
    { value: 'confirmed', label: `Confirmados ${counts.confirmed}` },
    { value: 'declined', label: `No asisten ${counts.declined}` },
  ];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: palette.background }}
      contentContainerStyle={{ padding: 16, paddingBottom: 32 }}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={{ color: palette.accent, fontSize: 11, fontWeight: '700', letterSpacing: 2 }}>
        EVENTOPS · KIOSK LIVE
      </Text>
      <Text style={{ color: palette.text, fontSize: 25, fontWeight: '700', marginTop: 8 }}>
        {event.name}
      </Text>
      <Text style={{ color: palette.muted, marginTop: 6 }}>{dateLabel}</Text>
      {event.venue ? <Text style={{ color: palette.muted, marginTop: 4 }}>{event.venue}</Text> : null}
      <View style={{
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
        marginTop: 16,
      }}>
        {[
          { label: 'TOTAL', value: counts.total, color: palette.accent },
          { label: 'PENDIENTES', value: counts.pending, color: palette.warning },
          { label: 'CONFIRMADOS', value: counts.confirmed, color: palette.success },
          { label: 'NO ASISTEN', value: counts.declined, color: palette.danger },
        ].map((item) => (
          <View key={item.label} style={{
            minWidth: '46%',
            flexGrow: 1,
            padding: 12,
            borderWidth: 1,
            borderColor: palette.border,
            borderRadius: 12,
            backgroundColor: palette.panel,
          }}>
            <Text style={{ color: item.color, fontSize: 11, fontWeight: '700' }}>{item.label}</Text>
            <Text style={{ color: palette.text, fontWeight: '700', fontSize: 23, marginTop: 4 }}>{item.value}</Text>
          </View>
        ))}
      </View>

      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Buscar invitado o mesa…"
        placeholderTextColor={palette.muted}
        accessibilityLabel="Buscar invitado o mesa"
        style={{
          marginTop: 18,
          borderWidth: 1,
          borderColor: palette.border,
          borderRadius: 10,
          padding: 12,
          color: palette.text,
          backgroundColor: palette.panel,
        }}
      />

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        {filterOptions.map((option) => (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityState={{ selected: filter === option.value }}
            onPress={() => setFilter(option.value)}
            style={{
              paddingHorizontal: 11,
              paddingVertical: 8,
              borderRadius: 18,
              borderWidth: 1,
              borderColor: filter === option.value ? palette.accent : palette.border,
              backgroundColor: filter === option.value ? '#243B5A' : palette.panel,
            }}
          >
            <Text style={{ color: filter === option.value ? palette.accent : palette.muted, fontSize: 12, fontWeight: '700' }}>
              {option.label}
            </Text>
          </Pressable>
        ))}
      </View>

      <Text style={{ color: palette.text, fontWeight: '700', marginTop: 20, marginBottom: 8 }}>
        INVITADOS · {visibleGuests.length}
      </Text>
      {visibleGuests.length === 0 ? (
        <Text style={{ color: palette.muted, paddingVertical: 20 }}>
          No hay invitados que coincidan con esta búsqueda.
        </Text>
      ) : visibleGuests.map((guest) => (
        <View
          key={guest.id}
          style={{
            borderWidth: 1,
            borderColor: palette.border,
            borderRadius: 12,
            backgroundColor: palette.panel,
            padding: 13,
            marginBottom: 9,
          }}
        >
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
            <Text style={{ color: palette.text, fontWeight: '700', flex: 1 }}>{guest.name}</Text>
            <Text style={{
              color: guest.rsvpStatus === 'confirmed'
                ? palette.success
                : guest.rsvpStatus === 'declined'
                  ? palette.danger
                  : palette.warning,
              fontWeight: '700',
              fontSize: 11,
            }}>
              {guest.rsvpStatus === 'confirmed' ? 'CONFIRMADO' : guest.rsvpStatus === 'declined' ? 'NO ASISTE' : 'PENDIENTE'}
            </Text>
          </View>
          <Text style={{ color: palette.muted, marginTop: 5 }}>
            {guest.tableId ? `Mesa ${guest.tableId}` : 'Mesa a asignar'}
          </Text>
          {guest.dietary ? (
            <Text style={{ color: palette.muted, marginTop: 4 }}>Nota alimentaria: {guest.dietary}</Text>
          ) : null}
          {guest.rsvpStatus === 'pending' && canConfirm ? (
            <View style={{ marginTop: 10 }}>
              <Button
                title={busyGuest === guest.id ? 'Guardando…' : 'Confirmar asistencia'}
                disabled={busyGuest !== null}
                onPress={() => void handleConfirm(guest.id)}
                color={palette.accent}
              />
            </View>
          ) : null}
        </View>
      ))}
      {actionError ? (
        <Text accessibilityRole="alert" style={{ color: palette.danger, marginTop: 12 }}>
          {actionError}
        </Text>
      ) : null}
      <Text style={{ color: palette.muted, fontSize: 11, marginTop: 10 }}>
        Vista del equipo del evento · {eventRole}. El presupuesto y el cronograma interno no se muestran aquí.
      </Text>
    </ScrollView>
  );
}

export default function Kiosk() {
  if (isMockMode()) {
    return (
      <MockProvider>
        <KioskMock />
      </MockProvider>
    );
  }
  return (
    <LiveProvider>
      <KioskLive />
    </LiveProvider>
  );
}
