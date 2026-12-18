import React, { useState } from 'react';
import { View, Text, ScrollView, Button, TextInput } from 'react-native';
import { useEventStore } from '../../src/store/useEventStore';
import { isMockMode } from '../../src/lib/env';
import { MockProvider, useMockDB } from '../../src/mocks/MockProvider';
import { LiveProvider, useLiveDB } from '../../src/live/LiveProvider';
import { GanttChart } from '../../src/components/GanttChart';
import { BudgetBoard } from '../../src/components/BudgetBoard';
import { SyncSemaphore } from '../../src/sync/SyncSemaphore';
import type { TNode } from '../../src/logistics/gantt';

// Mission Control: Gantt + QR/despacho + Shadow Budget + semáforo.
// Mock: opera 100% local en memoria. Live: misma vista contra WatermelonDB
// (offline-first); el syncEngine reconcilia con Supabase.

interface DashboardData {
  guests: { id: string; rsvp_status: string }[];
  providers: { id: string; name: string; status: string; qr_token: string }[];
  gantt: TNode[];
  budget: { concept: string; amount: number; taxRate?: number }[];
  advanceProvider: (id: string) => void;
}

function DashboardBody({ data, demo, delayedId }: { data: DashboardData; demo: boolean; delayedId?: string }) {
  const mode = useEventStore((s) => s.mode);
  const pending = data.guests.filter((g) => g.rsvp_status === 'pending').length;
  return (
    <ScrollView style={{ flex: 1, padding: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>
        MISSION CONTROL ({mode}) {demo ? '[DEMO LOCAL]' : '[LIVE]'}
      </Text>
      <SyncSemaphore />
      <Text style={{ fontFamily: 'monospace' }}>RSVP pendientes: {pending}/{data.guests.length}</Text>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 12 }}>
        {delayedId ? 'GANTT — demo: maquillaje +30min' : 'GANTT'}
      </Text>
      <GanttChart nodes={data.gantt} delayedId={delayedId} delayMin={delayedId ? 30 : 0} />
      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 12 }}>PROVEEDORES (despacho)</Text>
      {data.providers.map((p) => (
        <View key={p.id} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 }}>
          <Text style={{ fontFamily: 'monospace' }}>{p.name} · {p.status} · {p.qr_token}</Text>
          <Button title="›" onPress={() => data.advanceProvider(p.id)} />
        </View>
      ))}
      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 12 }}>PRESUPUESTO</Text>
      <BudgetBoard items={data.budget} />
    </ScrollView>
  );
}

function DashboardMock() {
  const { guests, providers, gantt, budget, advanceProvider } = useMockDB();
  return <DashboardBody data={{ guests, providers, gantt, budget, advanceProvider }} demo delayedId="makeup" />;
}

function DashboardLive() {
  const { eventId, guests, providers, gantt, budget, advanceProvider, loading, error, createEvent } = useLiveDB();
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  if (error) {
    return (
      <View style={{ flex: 1, padding: 16 }}>
        <SyncSemaphore />
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>Base local no disponible: {error}</Text>
      </View>
    );
  }
  if (loading) {
    return (
      <View style={{ flex: 1, padding: 16 }}>
        <SyncSemaphore />
        <Text style={{ fontFamily: 'monospace' }}>Cargando datos locales…</Text>
      </View>
    );
  }
  if (!eventId) {
    const onCreate = async () => {
      setCreateError(null);
      setCreating(true);
      try {
        await createEvent(name.trim() || 'Mi evento', new Date());
      } catch (e) {
        setCreateError(e instanceof Error ? e.message : String(e));
      } finally {
        setCreating(false);
      }
    };
    return (
      <View style={{ flex: 1, padding: 16 }}>
        <SyncSemaphore />
        <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>Sin eventos todavía</Text>
        <TextInput
          placeholder="Nombre del evento"
          value={name}
          onChangeText={setName}
          style={{ borderWidth: 1, borderColor: '#334', padding: 8, marginVertical: 8, color: '#E6EDF3' }}
        />
        <Button title={creating ? 'Creando…' : 'Crear evento'} onPress={onCreate} disabled={creating} />
        {createError ? <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{createError}</Text> : null}
      </View>
    );
  }
  return <DashboardBody data={{ guests, providers, gantt, budget, advanceProvider }} demo={false} />;
}

export default function Dashboard() {
  if (isMockMode()) {
    return (
      <MockProvider>
        <DashboardMock />
      </MockProvider>
    );
  }
  return (
    <LiveProvider>
      <DashboardLive />
    </LiveProvider>
  );
}
