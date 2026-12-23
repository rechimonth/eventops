import React, { useState } from 'react';
import { useRouter } from 'expo-router';
import { View, Text, ScrollView, Button, TextInput, Share } from 'react-native';
import { useEventStore } from '../../src/store/useEventStore';
import { isMockMode } from '../../src/lib/env';
import { MockProvider, useMockDB } from '../../src/mocks/MockProvider';
import { LiveProvider, useLiveDB, type LiveBudgetRow, type LiveGuest, type LiveProviderRow } from '../../src/live/LiveProvider';
import { LiveMembersPanel } from '../../src/live/LiveMembersPanel';
import { LiveAIPanel } from '../../src/live/LiveAIPanel';
import { QrCheckin } from '../../src/providers/QrCheckin';
import { AuditList } from '../../src/audit/AuditList';
import { GanttChart } from '../../src/components/GanttChart';
import { BudgetBoard } from '../../src/components/BudgetBoard';
import { SyncSemaphore } from '../../src/sync/SyncSemaphore';
import { LogoutButton } from '../../src/auth/LogoutButton';
import { SeatingPlanV2 } from '../../src/seating/SeatingPlanV2';
import { buildPublicRsvpUrl } from '../../src/lib/publicRsvp';
import { exportFieldEncryptionRecoveryCode } from '../../src/db/keyStore';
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
          <Text style={{ fontFamily: 'monospace' }}>{p.name} · {p.status} · QR asignado</Text>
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

// HITO 17: edición del evento raíz (nombre, fecha y venue) desde la UI live.
// `eventDate` viaja como fecha local a mediodía para no correrse de día por zona.
function formatDateInput(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseDateInput(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const date = new Date(y, m - 1, d, 12);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return date;
}

function parseCoordinateInput(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function LiveEventEditor() {
  const { eventId, events, updateEvent } = useLiveDB();
  const event = events.find((e) => e.id === eventId);
  const [name, setName] = useState(event?.name ?? '');
  const [dateText, setDateText] = useState(event ? formatDateInput(event.eventDate) : '');
  const [venue, setVenue] = useState(event?.venue ?? '');
  const [latText, setLatText] = useState(event?.venueLat != null ? String(event.venueLat) : '');
  const [lngText, setLngText] = useState(event?.venueLng != null ? String(event.venueLng) : '');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  if (!event) return null;

  const onSave = async () => {
    setFormError(null);
    setSaved(false);
    const eventDate = parseDateInput(dateText);
    if (!eventDate) {
      setFormError('Fecha inválida: usá AAAA-MM-DD');
      return;
    }
    const venueLat = parseCoordinateInput(latText);
    const venueLng = parseCoordinateInput(lngText);
    if (Number.isNaN(venueLat) || Number.isNaN(venueLng)) {
      setFormError('Coordenadas inválidas: usá números decimales');
      return;
    }
    if ((venueLat === null) !== (venueLng === null)) {
      setFormError('Latitud y longitud deben informarse juntas (o ambas vacías)');
      return;
    }
    setSaving(true);
    try {
      await updateEvent(event.id, {
        name: name.trim(),
        eventDate,
        venue: venue.trim() || null,
        venueLat,
        venueLng,
      });
      setSaved(true);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>EVENTO</Text>
      <TextInput
        placeholder="Nombre del evento"
        value={name}
        onChangeText={(value) => {
          setName(value);
          setSaved(false);
        }}
        style={inputStyle}
      />
      <TextInput
        placeholder="Fecha (AAAA-MM-DD)"
        value={dateText}
        onChangeText={(value) => {
          setDateText(value);
          setSaved(false);
        }}
        style={inputStyle}
      />
      <TextInput
        placeholder="Venue (vacío para limpiar)"
        value={venue}
        onChangeText={(value) => {
          setVenue(value);
          setSaved(false);
        }}
        style={inputStyle}
      />
      <TextInput
        placeholder="Latitud (ej. -34.9011)"
        value={latText}
        onChangeText={(value) => {
          setLatText(value);
          setSaved(false);
        }}
        keyboardType="numbers-and-punctuation"
        style={inputStyle}
      />
      <TextInput
        placeholder="Longitud (ej. -56.1645)"
        value={lngText}
        onChangeText={(value) => {
          setLngText(value);
          setSaved(false);
        }}
        keyboardType="numbers-and-punctuation"
        style={inputStyle}
      />
      <Button title={saving ? 'Guardando…' : 'Guardar evento'} onPress={onSave} disabled={saving} />
      {saved ? <Text style={{ fontFamily: 'monospace', color: '#3FB950' }}>Evento actualizado</Text> : null}
      {formError ? <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{formError}</Text> : null}
    </View>
  );
}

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

// HITO 16: edición de registros ya cargados (invitado, proveedor, ítem de
// presupuesto). Cada fila guarda solo los campos editados; el resto (mesa, RSVP,
// estado de despacho, monto) conserva su valor.
function LiveGuestRow({
  guest,
  onSave,
  onConfirm,
  onDelete,
  onShare,
  busy,
}: {
  guest: LiveGuest;
  onSave: (input: { fullName: string; phone: string | null }) => Promise<void>;
  onConfirm: () => Promise<void>;
  onDelete: () => Promise<void>;
  onShare: () => Promise<void>;
  busy: boolean;
}) {
  const [fullName, setFullName] = useState(guest.full_name);
  const [phone, setPhone] = useState(guest.phone ?? '');
  const confirmed = guest.rsvp_status === 'confirmed';
  return (
    <View style={{ marginVertical: 6 }}>
      <Text style={{ fontFamily: 'monospace' }}>
        {guest.full_name} · {guest.rsvp_status}
        {guest.tableId ? ` · mesa ${guest.tableId}` : ''}
      </Text>
      {guest.inviteSlug ? (
        <Text style={{ fontFamily: 'monospace', fontSize: 12, color: '#555' }}>
          Enlace RSVP individual disponible
        </Text>
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <TextInput
          placeholder="Nombre"
          value={fullName}
          onChangeText={setFullName}
          style={{ ...inputStyle, flex: 2, marginVertical: 0 }}
        />
        <TextInput
          placeholder="Teléfono"
          value={phone}
          onChangeText={setPhone}
          style={{ ...inputStyle, flex: 2, marginVertical: 0 }}
        />
        <Button
          title="Guardar"
          disabled={busy || fullName.trim() === ''}
          onPress={() => onSave({ fullName: fullName.trim(), phone: phone.trim() || null })}
        />
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' }}>
        <Button title={confirmed ? 'Confirmado' : 'Confirmar'} disabled={busy || confirmed} onPress={onConfirm} />
        {guest.inviteSlug ? (
          <Button title="Compartir RSVP" disabled={busy} onPress={() => void onShare()} />
        ) : null}
        <Button title="Borrar" disabled={busy} onPress={onDelete} />
      </View>
    </View>
  );
}

function LiveProviderEditRow({
  provider,
  onSave,
  onDelete,
  busy,
}: {
  provider: LiveProviderRow;
  onSave: (input: { name: string; category: string; phone: string | null }) => Promise<void>;
  onDelete: () => Promise<void>;
  busy: boolean;
}) {
  const [name, setName] = useState(provider.name);
  const [category, setCategory] = useState(provider.category);
  const [phone, setPhone] = useState(provider.phone ?? '');
  const canSave = name.trim() !== '' && category.trim() !== '';
  return (
    <View style={{ marginVertical: 6 }}>
      <Text style={{ fontFamily: 'monospace' }}>
        {provider.name} · {provider.category} · {provider.status}
      </Text>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <TextInput
          placeholder="Nombre"
          value={name}
          onChangeText={setName}
          style={{ ...inputStyle, flex: 2, marginVertical: 0 }}
        />
        <TextInput
          placeholder="Categoría"
          value={category}
          onChangeText={setCategory}
          style={{ ...inputStyle, flex: 2, marginVertical: 0 }}
        />
        <TextInput
          placeholder="Teléfono"
          value={phone}
          onChangeText={setPhone}
          style={{ ...inputStyle, flex: 2, marginVertical: 0 }}
        />
        <Button
          title="Guardar"
          disabled={busy || !canSave}
          onPress={() => onSave({ name: name.trim(), category: category.trim(), phone: phone.trim() || null })}
        />
        <Button title="Borrar" disabled={busy} onPress={onDelete} />
      </View>
    </View>
  );
}

function LiveBudgetEditRow({
  item,
  onSave,
  onDelete,
  busy,
}: {
  item: LiveBudgetRow;
  onSave: (input: { concept: string; taxRate: number }) => Promise<void>;
  onDelete: () => Promise<void>;
  busy: boolean;
}) {
  const [concept, setConcept] = useState(item.concept);
  const [taxPercent, setTaxPercent] = useState(String(Math.round(item.taxRate * 1000) / 10));
  const taxRate = Number(taxPercent) / 100;
  const canSave = concept.trim() !== '' && Number.isFinite(taxRate) && taxRate >= 0;
  return (
    <View style={{ marginVertical: 6 }}>
      <Text style={{ fontFamily: 'monospace' }}>
        {item.concept} · ${item.amount}
      </Text>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <TextInput
          placeholder="Concepto"
          value={concept}
          onChangeText={setConcept}
          style={{ ...inputStyle, flex: 2, marginVertical: 0 }}
        />
        <TextInput
          placeholder="IVA %"
          value={taxPercent}
          onChangeText={setTaxPercent}
          keyboardType="numeric"
          style={{ ...inputStyle, flex: 1, marginVertical: 0 }}
        />
        <Button
          title="Guardar"
          disabled={busy || !canSave}
          onPress={() => onSave({ concept: concept.trim(), taxRate })}
        />
        <Button title="Borrar" disabled={busy} onPress={onDelete} />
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
    updateGuest,
    updateProvider,
    updateBudgetItem,
    updateTimelineNode,
    moveTimelineNode,
    deleteRecord,
  } = useLiveDB();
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

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>GESTIÓN DE INVITADOS</Text>
      {guests.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin invitados todavía</Text>
      ) : (
        guests.map((g) => {
          return (
            <LiveGuestRow
              key={g.id}
              guest={g}
              onSave={(input) => run(`edit-guest:${g.id}`, () => updateGuest(g.id, input))}
              onConfirm={() => run(`rsvp:${g.id}`, () => confirmRsvp(g.id))}
              onDelete={() => run(`del:${g.id}`, () => deleteRecord('guests', g.id))}
              onShare={() => run(`share-rsvp:${g.id}`, async () => {
                if (!g.inviteSlug) throw new Error('Este invitado no tiene un enlace RSVP');
                const url = buildPublicRsvpUrl(g.inviteSlug);
                await Share.share({
                  title: 'Invitación a un evento',
                  message: `Hola ${g.full_name}, respondé si vas a asistir: ${url}`,
                  url,
                });
              })}
              busy={busy !== null}
            />
          );
        })
      )}

      <SeatingPlanV2
        guests={guests.map((guest) => ({
          id: guest.id,
          name: guest.full_name,
          tableId: guest.tableId,
        }))}
        onAssign={(guestId, tableId) =>
          run(`seat:${guestId}`, () => assignTable(guestId, tableId))
        }
      />

      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>
        EDICIÓN DE PROVEEDORES
      </Text>
      {providers.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin proveedores todavía</Text>
      ) : (
        providers.map((p) => (
          <LiveProviderEditRow
            key={p.id}
            provider={p}
            onSave={(input) => run(`edit-provider:${p.id}`, () => updateProvider(p.id, input))}
            onDelete={() => run(`del:${p.id}`, () => deleteRecord('providers', p.id))}
            busy={busy !== null}
          />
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
        EDICIÓN DE ÍTEMS DE PRESUPUESTO
      </Text>
      {budget.length === 0 ? (
        <Text style={{ fontFamily: 'monospace' }}>Sin ítems todavía</Text>
      ) : (
        budget.map((b) => (
          <LiveBudgetEditRow
            key={b.id}
            item={b}
            onSave={(input) => run(`edit-budget:${b.id}`, () => updateBudgetItem(b.id, input))}
            onDelete={() => run(`del:${b.id}`, () => deleteRecord('budget_items', b.id))}
            busy={busy !== null}
          />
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

function LocalEncryptionRecoveryPanel() {
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generateCode = async () => {
    setError(null);
    setBusy(true);
    try {
      const code = await exportFieldEncryptionRecoveryCode();
      setRecoveryCode(code);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const shareCode = async () => {
    if (!recoveryCode) return;
    try {
      await Share.share({
        title: 'Código de recuperación de EventOps',
        message: recoveryCode,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <View style={{ marginTop: 20, padding: 12, borderWidth: 1, borderColor: '#8B6A32' }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>RESPALDO DE CLAVE LOCAL</Text>
      <Text style={{ fontFamily: 'monospace', marginTop: 6 }}>
        El código permite descifrar una copia local de los datos de este dispositivo. Guardalo en un
        gestor de contraseñas o soporte físico seguro. No lo compartas por chats ni lo incluyas en
        capturas.
      </Text>
      {!recoveryCode ? (
        <Button title={busy ? 'Generando…' : 'Mostrar código de recuperación'} onPress={() => void generateCode()} disabled={busy} />
      ) : (
        <>
          <Text selectable style={{ fontFamily: 'monospace', marginVertical: 10, color: '#D29922' }}>
            {recoveryCode}
          </Text>
          <Button title="Compartir / guardar en un lugar seguro" onPress={() => void shareCode()} />
          <Button title="Ocultar código" onPress={() => setRecoveryCode(null)} />
        </>
      )}
      {error ? <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{error}</Text> : null}
    </View>
  );
}

function DashboardLive() {
  const router = useRouter();
  const openBackup = () => router.replace('/backup' as any);
  const {
    eventId,
    eventRole,
    roleLoading,
    storageReady,
    storageError,
    guests,
    providers,
    gantt,
    budget,
    advanceProvider,
    loading,
    error,
    createEvent,
    restoreEncryptionKey,
  } = useLiveDB();
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);

  if (!storageReady) {
    return (
      <View style={{ flex: 1, padding: 16 }}>
        <SyncSemaphore />
        <Text style={{ fontFamily: 'monospace' }}>Verificando cifrado local…</Text>
        <Button title="Backup / restauración local" onPress={openBackup} />
      </View>
    );
  }
  if (storageError) {
    return (
      <View style={{ flex: 1, padding: 16 }}>
        <SyncSemaphore />
        <Button title="Backup / restauración local" onPress={openBackup} />
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{storageError}</Text>
        <Text style={{ fontFamily: 'monospace', marginTop: 8 }}>
          Usá un build nativo con SecureStore configurado o activá el modo demo sin datos reales.
        </Text>
        {storageError.includes('(recovery_required)') ? (
          <View style={{ marginTop: 16, padding: 12, borderWidth: 1, borderColor: '#8B6A32' }}>
            <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>RECUPERAR CLAVE LOCAL</Text>
            <Text style={{ fontFamily: 'monospace', marginTop: 6 }}>
              Ingresá el código de recuperación que guardaste previamente. Se verificará contra un
              dato cifrado antes de guardar la clave. Un código incorrecto no modifica el almacenamiento.
            </Text>
            <TextInput
              value={recoveryCode}
              onChangeText={setRecoveryCode}
              placeholder="eventops-recovery-v1:…"
              autoCapitalize="none"
              autoCorrect={false}
              style={{ borderWidth: 1, borderColor: '#334', padding: 8, marginVertical: 8, color: '#E6EDF3' }}
            />
            <Button
              title={recoveryBusy ? 'Verificando…' : 'Verificar y restaurar clave'}
              onPress={() => {
                setRecoveryError(null);
                setRecoveryBusy(true);
                void restoreEncryptionKey(recoveryCode.trim())
                  .then(() => setRecoveryCode(''))
                  .catch((cause) => setRecoveryError(cause instanceof Error ? cause.message : String(cause)))
                  .finally(() => setRecoveryBusy(false));
              }}
              disabled={recoveryBusy || recoveryCode.trim() === ''}
            />
            {recoveryError ? (
              <Text style={{ fontFamily: 'monospace', color: '#FF6B6B', marginTop: 8 }}>{recoveryError}</Text>
            ) : null}
          </View>
        ) : null}
        <LogoutButton />
      </View>
    );
  }
  if (error) {
    return (
      <View style={{ flex: 1, padding: 16 }}>
        <SyncSemaphore />
        <Button title="Backup / restauración local" onPress={openBackup} />
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>Base local no disponible: {error}</Text>
        <LogoutButton />
      </View>
    );
  }
  if (loading || (eventId && roleLoading)) {
    return (
      <View style={{ flex: 1, padding: 16 }}>
        <SyncSemaphore />
        <Button title="Backup / restauración local" onPress={openBackup} />
        <Text style={{ fontFamily: 'monospace' }}>
          {loading ? 'Cargando datos locales…' : 'Verificando permisos del evento…'}
        </Text>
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
        <Button title="Backup / restauración local" onPress={openBackup} />
        <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>Sin eventos todavía</Text>
        <TextInput
          placeholder="Nombre del evento"
          value={name}
          onChangeText={setName}
          style={{ borderWidth: 1, borderColor: '#334', padding: 8, marginVertical: 8, color: '#E6EDF3' }}
        />
        <Button title={creating ? 'Creando…' : 'Crear evento'} onPress={onCreate} disabled={creating} />
        {createError ? <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{createError}</Text> : null}
        <LogoutButton />
      </View>
    );
  }
  return (
    <DashboardBody
      data={{ guests, providers, gantt, budget, advanceProvider }}
      demo={false}
      actions={
        <>
          <Button title="Backup / restauración local" onPress={openBackup} />
          {eventRole === 'owner' ? <LocalEncryptionRecoveryPanel /> : null}
          {eventRole === 'owner' ? <LiveEventEditor key={eventId} /> : null}
          {eventRole === 'owner' || eventRole === 'manager' ? (
            <>
              <LiveCreateForms />
              <LiveManagePanel />
              <QrCheckin key={`qr:${eventId}`} eventId={eventId} />
            </>
          ) : null}
          <LiveMembersPanel key={`members:${eventId}`} />
          <LiveAIPanel key={`ai:${eventId}`} />
          <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 16 }}>
            AUDITORÍA
          </Text>
          <AuditList key={`audit:${eventId}`} eventId={eventId} />
          <LogoutButton />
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
