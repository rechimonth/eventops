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
  guests: { id: string; full_name?: string; rsvp_status: string }[];
  providers: { id: string; name: string; status: string; qr_token: string }[];
  gantt: TNode[];
  budget: { id?: string; concept: string; amount: number; taxRate?: number }[];
  advanceProvider: (id: string) => void;
}

function DashboardBody({
  data,
  demo,
  delayedId,
  actions,
}: {
  data: DashboardData;
  demo: boolean;
  delayedId?: string;
  actions?: React.ReactNode;
}) {
  const mode = useEventStore((s) => s.mode);
  const pending = data.guests.filter((g) => g.rsvp_status === 'pending').length;
  return (
    <ScrollView style={{ flex: 1, padding: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>
        MISSION CONTROL ({mode}) {demo ? '[DEMO LOCAL]' : '[LIVE]'}
      </Text>
      <SyncSemaphore />
      <Text style={{ fontFamily: 'monospace' }}>RSVP pendientes: {pending}/{data.guests.length}</Text>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 12 }}>INVITADOS</Text>
      {data.guests.map((g) => (
        <Text key={g.id} style={{ fontFamily: 'monospace' }}>
          {g.full_name ?? g.id} · {g.rsvp_status}
        </Text>
      ))}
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
      {actions}
    </ScrollView>
  );
}

const inputStyle = {
  borderWidth: 1,
  borderColor: '#334',
  padding: 8,
  marginVertical: 4,
  color: '#E6EDF3',
} as const;

// HITO 12/13: alta de invitados, proveedores, nodos y presupuesto desde la UI live.
// Escribe contra WatermelonDB (offline-first); el syncEngine lo empuja después.
function LiveBudgetAmountRow({
  item,
  onSave,
  busy,
}: {
  item: { id: string; concept: string; amount: number };
  onSave: (itemId: string, amount: number) => Promise<void>;
  busy: boolean;
}) {
  const [value, setValue] = useState(String(item.amount));
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', marginVertical: 4 }}>
      <Text style={{ fontFamily: 'monospace', flex: 1 }}>
        {item.concept} · ${item.amount}
      </Text>
      <TextInput
        placeholder="Monto"
        value={value}
        onChangeText={setValue}
        keyboardType="numeric"
        style={{ ...inputStyle, flex: 1, marginVertical: 0 }}
      />
      <Button
        title="Guardar"
        disabled={busy || value.trim() === ''}
        onPress={() => onSave(item.id, Number(value))}
      />
    </View>
  );
}

function LiveCreateForms() {
  const {
    guests,
    budget,
    createGuest,
    createProvider,
    createTimelineNode,
    createBudgetItem,
    setBudgetItemAmount,
  } = useLiveDB();
  const [guestName, setGuestName] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [providerName, setProviderName] = useState('');
  const [category, setCategory] = useState('Catering');
  const [nodeTitle, setNodeTitle] = useState('');
  const [offsetMin, setOffsetMin] = useState('0');
  const [durationMin, setDurationMin] = useState('60');
  const [concept, setConcept] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const run = async (action: () => Promise<void>) => {
    setFormError(null);
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const addGuest = () =>
    run(async () => {
      await createGuest({
        fullName: guestName,
        phone: guestPhone.trim() || undefined,
      });
      setGuestName('');
      setGuestPhone('');
    });

  const addProvider = () =>
    run(async () => {
      await createProvider({ name: providerName, category });
      setProviderName('');
    });

  const addNode = () =>
    run(async () => {
      const offset = Number(offsetMin);
      const duration = Number(durationMin);
      if (!Number.isFinite(offset) || !Number.isFinite(duration) || duration <= 0) {
        throw new Error('Inicio y duración deben ser números de minutos (duración > 0)');
      }
      const start = Date.now() + offset * 60_000;
      await createTimelineNode({
        title: nodeTitle,
        startsAt: start,
        endsAt: start + duration * 60_000,
      });
      setNodeTitle('');
    });

  const addBudgetItem = () =>
    run(async () => {
      const parsed = Number(amount);
      if (!Number.isFinite(parsed)) throw new Error('El monto debe ser un número');
      await createBudgetItem({ concept, amount: parsed });
      setConcept('');
      setAmount('');
    });

  const saveAmount = (itemId: string, next: number) =>
    run(async () => {
      if (!Number.isFinite(next)) throw new Error('El monto debe ser un número');
      await setBudgetItemAmount(itemId, next);
    });

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>ALTA DE INVITADO</Text>
      <TextInput
        placeholder="Nombre del invitado"
        value={guestName}
        onChangeText={setGuestName}
        style={inputStyle}
      />
      <TextInput
        placeholder="Teléfono (opcional)"
        value={guestPhone}
        onChangeText={setGuestPhone}
        style={inputStyle}
      />
      <Button
        title={busy ? 'Guardando…' : 'Agregar invitado'}
        onPress={addGuest}
        disabled={busy || guestName.trim() === ''}
      />

      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>ALTA DE PROVEEDOR</Text>
      <TextInput
        placeholder="Nombre del proveedor"
        value={providerName}
        onChangeText={setProviderName}
        style={inputStyle}
      />
      <TextInput placeholder="Categoría" value={category} onChangeText={setCategory} style={inputStyle} />
      <Button
        title={busy ? 'Guardando…' : 'Agregar proveedor'}
        onPress={addProvider}
        disabled={busy || providerName.trim() === ''}
      />

      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>ALTA DE NODO (cronograma)</Text>
      <TextInput
        placeholder="Título del nodo"
        value={nodeTitle}
        onChangeText={setNodeTitle}
        style={inputStyle}
      />
      <TextInput
        placeholder="Inicio (min desde ahora)"
        value={offsetMin}
        onChangeText={setOffsetMin}
        keyboardType="numeric"
        style={inputStyle}
      />
      <TextInput
        placeholder="Duración (min)"
        value={durationMin}
        onChangeText={setDurationMin}
        keyboardType="numeric"
        style={inputStyle}
      />
      <Button
        title={busy ? 'Guardando…' : 'Agregar nodo'}
        onPress={addNode}
        disabled={busy || nodeTitle.trim() === ''}
      />

      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>ALTA DE ÍTEM DE PRESUPUESTO</Text>
      <TextInput
        placeholder="Concepto"
        value={concept}
        onChangeText={setConcept}
        style={inputStyle}
      />
      <TextInput
        placeholder="Monto"
        value={amount}
        onChangeText={setAmount}
        keyboardType="numeric"
        style={inputStyle}
      />
      <Button
        title={busy ? 'Guardando…' : 'Agregar ítem'}
        onPress={addBudgetItem}
        disabled={busy || concept.trim() === '' || amount.trim() === ''}
      />

      {budget.length > 0 ? (
        <>
          <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>
            ACTUALIZAR MONTO
          </Text>
          {budget.map((item) => (
            <LiveBudgetAmountRow key={item.id} item={item} onSave={saveAmount} busy={busy} />
          ))}
        </>
      ) : null}

      <Text style={{ fontFamily: 'monospace', marginTop: 8 }}>Invitados cargados: {guests.length}</Text>
      {formError ? <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{formError}</Text> : null}
    </View>
  );
}

// HITO 15: edición y reordenamiento de nodos del cronograma. Antes la UI solo
// podía crear y borrar: un nodo mal cargado quedaba inmóvil. Guarda título y
// duración (minutos) conservando el inicio, y permite subir/bajar la posición.
function LiveTimelineNodeRow({
  node,
  isFirst,
  isLast,
  onSave,
  onMove,
  onDelete,
  busy,
}: {
  node: { id: string; title: string; startsAt: number; endsAt: number };
  isFirst: boolean;
  isLast: boolean;
  onSave: (nodeId: string, input: { title: string; endsAt: number }) => Promise<void>;
  onMove: (nodeId: string, direction: 'up' | 'down') => Promise<void>;
  onDelete: (nodeId: string) => Promise<void>;
  busy: boolean;
}) {
  const [title, setTitle] = useState(node.title);
  const [durationMin, setDurationMin] = useState(
    String(Math.max(1, Math.round((node.endsAt - node.startsAt) / 60000))),
  );
  const duration = Number(durationMin);
  const canSave =
    title.trim() !== '' && Number.isFinite(duration) && duration > 0;

  return (
    <View style={{ marginVertical: 6 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <TextInput
          placeholder="Título"
          value={title}
          onChangeText={setTitle}
          style={{ ...inputStyle, flex: 2, marginVertical: 0 }}
        />
        <TextInput
          placeholder="Duración (min)"
          value={durationMin}
          onChangeText={setDurationMin}
          keyboardType="numeric"
          style={{ ...inputStyle, flex: 1, marginVertical: 0 }}
        />
        <Button
          title="Guardar"
          disabled={busy || !canSave}
          onPress={() =>
            onSave(node.id, { title: title.trim(), endsAt: node.startsAt + duration * 60000 })
          }
        />
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <Button
          title="↑"
          disabled={busy || isFirst}
          onPress={() => onMove(node.id, 'up')}
        />
        <Button
          title="↓"
          disabled={busy || isLast}
          onPress={() => onMove(node.id, 'down')}
        />
        <Button title="Borrar" disabled={busy} onPress={() => onDelete(node.id)} />
      </View>
    </View>
  );
}

// HITO 14: gestión de lo ya cargado — asignar mesa, confirmar RSVP y borrar.
// El borrado es local (tombstone) y el syncEngine lo propaga como soft delete;
// la UI nunca emite un DELETE remoto.
function LiveManagePanel() {
  const {
    guests,
    providers,
    gantt,
    budget,
    assignTable,
    confirmRsvp,
    updateTimelineNode,
    moveTimelineNode,
    deleteRecord,
  } = useLiveDB();
  const [tables, setTables] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);

  const run = async (key: string, action: () => Promise<void>) => {
    setPanelError(null);
    setBusy(key);
    try {
      await action();
    } catch (e) {
      setPanelError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const setTableInput = (guestId: string, value: string) =>
    setTables((prev) => ({ ...prev, [guestId]: value }));

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>GESTIÓN DE INVITADOS</Text>
      {guests.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin invitados todavía</Text>
      ) : (
        guests.map((g) => {
          const tableValue = tables[g.id] ?? g.tableId ?? '';
          const confirmed = g.rsvp_status === 'confirmed';
          return (
            <View key={g.id} style={{ marginVertical: 6 }}>
              <Text style={{ fontFamily: 'monospace' }}>
                {g.full_name} · {g.rsvp_status}
                {g.tableId ? ` · mesa ${g.tableId}` : ''}
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <TextInput
                  placeholder="Mesa"
                  value={tableValue}
                  onChangeText={(v) => setTableInput(g.id, v)}
                  style={{ ...inputStyle, flex: 1, marginVertical: 0 }}
                />
                <Button
                  title="Asignar"
                  disabled={busy !== null || tableValue.trim() === ''}
                  onPress={() =>
                    run(`table:${g.id}`, () => assignTable(g.id, tableValue.trim()))
                  }
                />
                <Button
                  title={confirmed ? 'Confirmado' : 'Confirmar'}
                  disabled={busy !== null || confirmed}
                  onPress={() => run(`rsvp:${g.id}`, () => confirmRsvp(g.id))}
                />
                <Button
                  title="Borrar"
                  disabled={busy !== null}
                  onPress={() => run(`del:${g.id}`, () => deleteRecord('guests', g.id))}
                />
              </View>
            </View>
          );
        })
      )}

      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>
        BAJA DE PROVEEDORES
      </Text>
      {providers.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin proveedores todavía</Text>
      ) : (
        providers.map((p) => (
          <View
            key={p.id}
            style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
          >
            <Text style={{ fontFamily: 'monospace', flex: 1 }}>
              {p.name} · {p.category}
            </Text>
            <Button
              title="Borrar"
              disabled={busy !== null}
              onPress={() => run(`del:${p.id}`, () => deleteRecord('providers', p.id))}
            />
          </View>
        ))
      )}

      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>
        CRONOGRAMA (editar / reordenar / borrar)
      </Text>
      {gantt.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin nodos todavía</Text>
      ) : (
        gantt.map((n, index) => (
          <LiveTimelineNodeRow
            key={n.id}
            node={{ id: n.id, title: n.title, startsAt: n.startsAt, endsAt: n.endsAt }}
            isFirst={index === 0}
            isLast={index === gantt.length - 1}
            busy={busy !== null}
            onSave={(id, input) => run(`edit:${id}`, () => updateTimelineNode(id, input))}
            onMove={(id, direction) => run(`move:${id}`, () => moveTimelineNode(id, direction))}
            onDelete={(id) => run(`del:${id}`, () => deleteRecord('timeline_nodes', id))}
          />
        ))
      )}

      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>
        BAJA DE ÍTEMS DE PRESUPUESTO
      </Text>
      {budget.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin ítems todavía</Text>
      ) : (
        budget.map((b) => (
          <View
            key={b.id}
            style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
          >
            <Text style={{ fontFamily: 'monospace', flex: 1 }}>
              {b.concept} · ${b.amount}
            </Text>
            <Button
              title="Borrar"
              disabled={busy !== null}
              onPress={() => run(`del:${b.id}`, () => deleteRecord('budget_items', b.id))}
            />
          </View>
        ))
      )}

      {panelError ? (
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{panelError}</Text>
      ) : null}
    </View>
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
  return (
    <DashboardBody
      data={{ guests, providers, gantt, budget, advanceProvider }}
      demo={false}
      actions={
        <>
          <LiveCreateForms />
          <LiveManagePanel />
        </>
      }
    />
  );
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
