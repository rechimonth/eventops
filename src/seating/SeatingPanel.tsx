import React, { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { DEFAULT_TABLES, type TableDef } from './tables';
import {
  autoSeat,
  buildSeatingPlan,
  seatingSummary,
  type SeatAssignment,
  type SeatGuest,
} from './plan';

// HITO 94: plano del salón accesible desde el panel. La mesa activa es el
// destino; tocar un invitado lo sienta ahí y "Quitar" lo deja sin mesa. Todo
// pasa por el repositorio local (offline-first), así que funciona sin red.

const MAX_ROWS = 120;

interface Props {
  guests: SeatGuest[];
  onAssign: (guestId: string, tableId: string) => void | Promise<void>;
  onUnassign: (guestId: string) => void | Promise<void>;
  onAutoSeat: (assignments: SeatAssignment[]) => void | Promise<void>;
  tables?: readonly TableDef[];
  busy?: boolean;
}

export function SeatingPanel({
  guests,
  onAssign,
  onUnassign,
  onAutoSeat,
  tables = DEFAULT_TABLES,
  busy = false,
}: Props) {
  const plan = useMemo(() => buildSeatingPlan(guests, tables), [guests, tables]);
  const [active, setActive] = useState<string>(tables[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);

  const destination = plan.tables.find((t) => t.id === active) ?? plan.tables[0];
  const nameById = useMemo(() => new Map(guests.map((g) => [g.id, g.name])), [guests]);

  const rows = useMemo(() => {
    const unassigned = plan.unassigned.map((g) => ({ id: g.id, name: g.name, tableId: null as string | null }));
    const seated = guests
      .filter((g) => (g.tableId ?? '').trim() !== '')
      .map((g) => ({ id: g.id, name: g.name, tableId: g.tableId as string }))
      .sort((a, b) => a.tableId.localeCompare(b.tableId) || a.name.localeCompare(b.name));
    return [...unassigned, ...seated];
  }, [guests, plan.unassigned]);

  const run = async (action: () => void | Promise<void>) => {
    if (busy) return;
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const assign = (guestId: string) => {
    if (!destination) return;
    setHint(null);
    void run(() => onAssign(guestId, destination.id));
  };

  const unassign = (guestId: string) => {
    setHint(null);
    void run(() => onUnassign(guestId));
  };

  const seatEveryone = () => {
    const result = autoSeat(guests, tables);
    if (result.assignments.length === 0) {
      setHint(
        plan.unassigned.length === 0
          ? 'Todos los invitados ya tienen mesa.'
          : 'No quedan sillas libres en las mesas declaradas.',
      );
      return;
    }
    setHint(null);
    void run(async () => {
      await onAutoSeat(result.assignments);
      setHint(
        result.unseated.length > 0
          ? `${result.assignments.length} acomodados · ${result.unseated.length} quedaron sin silla`
          : `${result.assignments.length} invitados acomodados`,
      );
    });
  };

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>MESAS</Text>
      <Text style={{ fontFamily: 'monospace', marginTop: 4 }}>{seatingSummary(plan)}</Text>

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginVertical: 8 }}>
        {plan.tables.map((table) => {
          const selected = table.id === active;
          const label =
            table.seats === null
              ? `${table.id} (?) · ${table.seated}`
              : `${table.id} · ${table.seated}/${table.seats}${table.overflow > 0 ? ' ⚠' : ''}`;
          return (
            <Pressable
              key={table.id}
              accessibilityRole="button"
              accessibilityLabel={`Elegir ${table.id} como mesa destino`}
              accessibilityState={{ selected }}
              onPress={() => setActive(table.id)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                marginRight: 8,
                marginBottom: 8,
                borderRadius: 16,
                backgroundColor: selected ? '#2B7FFF' : '#DDD',
              }}
            >
              <Text style={{ fontFamily: 'monospace', color: selected ? '#fff' : '#111' }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={{ fontFamily: 'monospace' }}>
        {destination
          ? destination.seats === null
            ? `Destino: ${destination.id} · capacidad desconocida`
            : `Destino: ${destination.id} · ${destination.seated}/${destination.seats}${
                destination.overflow > 0 ? ' — SOBRECUPO' : ''
              }`
          : 'Sin mesas declaradas'}
      </Text>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Acomodar automáticamente a los invitados sin mesa"
        onPress={seatEveryone}
        disabled={busy || plan.unassigned.length === 0}
        style={{
          marginTop: 8,
          padding: 10,
          borderRadius: 8,
          backgroundColor: plan.unassigned.length === 0 || busy ? '#334' : '#1F6FEB',
        }}
      >
        <Text style={{ fontFamily: 'monospace', color: '#E6EDF3', textAlign: 'center' }}>
          Acomodar automáticamente ({plan.unassigned.length} sin mesa)
        </Text>
      </Pressable>

      {hint ? <Text style={{ fontFamily: 'monospace', marginTop: 8 }}>{hint}</Text> : null}
      {error ? (
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B', marginTop: 8 }}>{error}</Text>
      ) : null}

      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 12 }}>
        Invitados ({rows.length})
      </Text>
      {rows.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin invitados todavía.</Text>
      ) : null}
      {rows.slice(0, MAX_ROWS).map((row) => (
        <View
          key={row.id}
          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 2 }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              destination
                ? `Sentar a ${row.name} en ${destination.id}`
                : `Elegir mesa para ${row.name}`
            }
            onPress={() => assign(row.id)}
            disabled={busy || !destination}
            style={{ flex: 1 }}
          >
            <Text style={{ fontFamily: 'monospace' }}>
              {nameById.get(row.id) ?? row.name} · {row.tableId ?? 'sin mesa'}
            </Text>
          </Pressable>
          {row.tableId ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Quitar a ${row.name} de su mesa`}
              onPress={() => unassign(row.id)}
              disabled={busy}
              style={{ paddingHorizontal: 8, paddingVertical: 2 }}
            >
              <Text style={{ fontFamily: 'monospace', color: '#FF9F43' }}>Quitar</Text>
            </Pressable>
          ) : null}
        </View>
      ))}
      {rows.length > MAX_ROWS ? (
        <Text style={{ fontFamily: 'monospace', marginTop: 4 }}>
          Mostrando {MAX_ROWS} de {rows.length}. Acomodá automáticamente o usá la lista de invitados.
        </Text>
      ) : null}
    </View>
  );
}
