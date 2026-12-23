import React, { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { DEFAULT_TABLES } from './tables';
import { canAssignGuestToTable, getTableCapacity } from './seatAssignment';

export interface SeatingGuest {
  id: string;
  name: string;
  tableId?: string;
}

export function SeatingPlanV2({
  guests,
  onAssign,
  readOnly = false,
}: {
  guests: SeatingGuest[];
  onAssign: (guestId: string, tableId: string) => Promise<void> | void;
  readOnly?: boolean;
}) {
  const [tableId, setTableId] = useState(DEFAULT_TABLES[0]?.id ?? '');
  const [busyGuestId, setBusyGuestId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const table = DEFAULT_TABLES.find((item) => item.id === tableId) ?? DEFAULT_TABLES[0];
  const capacity = useMemo(
    () => table ? getTableCapacity(guests, table) : null,
    [guests, table],
  );

  if (!table || !capacity) {
    return <Text accessibilityRole="alert">No hay mesas configuradas.</Text>;
  }

  const handleAssign = async (guestId: string) => {
    if (readOnly || busyGuestId || !canAssignGuestToTable(guests, guestId, table)) return;
    setError(null);
    setBusyGuestId(guestId);
    try {
      await onAssign(guestId, table.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No se pudo asignar la mesa.');
    } finally {
      setBusyGuestId(null);
    }
  };

  return (
    <View style={{ marginTop: 20, padding: 14, borderRadius: 14, backgroundColor: '#151B26' }}>
      <Text style={{ color: '#E6EDF3', fontWeight: '700', fontSize: 16 }}>
        PLANO DE MESAS
      </Text>
      <Text style={{ color: '#9AA4B2', marginTop: 4, lineHeight: 20 }}>
        Elegí una mesa y asigná o mové invitados. Las capacidades se comprueban antes de guardar.
      </Text>

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 12, gap: 8 }}>
        {DEFAULT_TABLES.map((item) => {
          const itemCapacity = getTableCapacity(guests, item);
          const selected = tableId === item.id;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={`Mesa ${item.id}, ${itemCapacity.seated} de ${itemCapacity.capacity} lugares`}
              onPress={() => setTableId(item.id)}
              style={{
                minWidth: 92,
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: selected ? '#8AB4F8' : '#334155',
                backgroundColor: selected ? '#243B5A' : '#0F1724',
              }}
            >
              <Text style={{ color: '#E6EDF3', fontWeight: '700' }}>
                {item.shape === 'round' ? '●' : '■'} {item.id}
              </Text>
              <Text style={{ color: itemCapacity.full ? '#F0B429' : '#9AA4B2', fontSize: 12, marginTop: 4 }}>
                {itemCapacity.seated}/{itemCapacity.capacity}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={{ marginTop: 14 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text style={{ color: '#E6EDF3', fontWeight: '700' }}>
            {table.id} · {table.shape === 'round' ? 'Redonda' : 'Rectangular'}
          </Text>
          <Text style={{ color: capacity.full ? '#F0B429' : '#3FB950', fontWeight: '700' }}>
            {capacity.full ? 'COMPLETA' : `${capacity.available} lugares libres`}
          </Text>
        </View>
        <View style={{ height: 8, backgroundColor: '#334155', borderRadius: 8, overflow: 'hidden', marginTop: 8 }}>
          <View
            style={{
              height: 8,
              width: `${Math.min(100, capacity.capacity > 0 ? (capacity.seated / capacity.capacity) * 100 : 0)}%`,
              backgroundColor: capacity.full ? '#D29922' : '#3FB950',
            }}
          />
        </View>
        {capacity.overCapacity > 0 ? (
          <Text accessibilityRole="alert" style={{ color: '#F0B429', marginTop: 6 }}>
            Esta mesa supera su capacidad por {capacity.overCapacity}. No se permiten nuevas asignaciones.
          </Text>
        ) : null}
      </View>

      <Text style={{ color: '#E6EDF3', fontWeight: '700', marginTop: 16 }}>
        INVITADOS ({guests.length})
      </Text>
      {guests.length === 0 ? (
        <Text style={{ color: '#9AA4B2', marginTop: 8 }}>Todavía no hay invitados para asignar.</Text>
      ) : guests.map((guest) => {
        const alreadyHere = guest.tableId === table.id;
        const allowed = canAssignGuestToTable(guests, guest.id, table);
        const label = alreadyHere
          ? 'En esta mesa'
          : guest.tableId
            ? `Mover desde ${guest.tableId}`
            : 'Asignar';
        return (
          <View
            key={guest.id}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingVertical: 9,
              borderBottomWidth: 1,
              borderBottomColor: '#293548',
              gap: 8,
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#E6EDF3' }}>{guest.name}</Text>
              <Text style={{ color: '#9AA4B2', fontSize: 12 }}>
                {guest.tableId ? `Mesa actual: ${guest.tableId}` : 'Sin mesa asignada'}
              </Text>
            </View>
            {!readOnly ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: alreadyHere || !allowed || busyGuestId !== null }}
                accessibilityLabel={`${label} para ${guest.name} en ${table.id}`}
                disabled={alreadyHere || !allowed || busyGuestId !== null}
                onPress={() => void handleAssign(guest.id)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  backgroundColor: alreadyHere ? '#263445' : allowed ? '#315E49' : '#3B414A',
                  opacity: alreadyHere || !allowed || busyGuestId !== null ? 0.65 : 1,
                }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700' }}>
                  {busyGuestId === guest.id ? 'Guardando…' : label}
                </Text>
              </Pressable>
            ) : (
              <Text style={{ color: '#9AA4B2', fontSize: 12 }}>{label}</Text>
            )}
          </View>
        );
      })}
      {error ? (
        <Text accessibilityRole="alert" style={{ color: '#FF6B6B', marginTop: 12 }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}
