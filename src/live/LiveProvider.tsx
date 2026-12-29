import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { EventModel } from '../db/models';
import { database } from '../db/database';
import * as repo from '../db/repository';
import type {
  DeletableTable,
  NewBudgetItemInput,
  NewGuestInput,
  NewProviderInput,
  NewTimelineNodeInput,
  UpdateBudgetItemInput,
  UpdateEventInput,
  UpdateGuestInput,
  UpdateProviderInput,
  UpdateTimelineNodeInput,
} from '../db/repository';
import type { TNode } from '../logistics/gantt';
import type { GuestImportRow } from '../guests/guestCsv';
import { useEventStore } from '../store/useEventStore';
import { supabase } from '../lib/supabase';

// HITO 11: proveedor de datos LIVE. Misma forma que MockProvider pero respaldado
// por WatermelonDB: la UI lee/escribe local (offline-first) y el syncEngine
// reconcilia con Supabase. Si la DB local no está lista, `error` lo expone en vez
// de mostrar una pantalla vacía silenciosa.

export interface LiveGuest {
  id: string;
  full_name: string;
  phone?: string;
  rsvp_status: string;
  tableId?: string | null;
  dietary?: string;
  inviteSlug?: string;
}

export interface LiveProviderRow {
  id: string;
  name: string;
  phone?: string;
  status: string;
  qr_token: string;
  category: string;
}

export interface LiveBudgetRow {
  id: string;
  concept: string;
  amount: number;
  taxRate: number;
}

interface LiveDB {
  eventId: string | null;
  events: EventModel[];
  guests: LiveGuest[];
  providers: LiveProviderRow[];
  gantt: TNode[];
  budget: LiveBudgetRow[];
  loading: boolean;
  error: string | null;
  assignTable: (guestId: string, tableId: string) => Promise<void>;
  unassignTable: (guestId: string) => Promise<void>;
  assignTables: (assignments: { guestId: string; tableId: string }[]) => Promise<void>;
  confirmRsvp: (guestId: string) => Promise<void>;
  advanceProvider: (providerId: string) => Promise<void>;
  createEvent: (name: string, eventDate: Date) => Promise<void>;
  updateEvent: (eventId: string, input: UpdateEventInput) => Promise<void>;
  createGuest: (input: Omit<NewGuestInput, 'eventId'>) => Promise<void>;
  importGuests: (rows: GuestImportRow[]) => Promise<number>;
  createProvider: (input: Omit<NewProviderInput, 'eventId'>) => Promise<void>;
  createTimelineNode: (input: Omit<NewTimelineNodeInput, 'eventId'>) => Promise<void>;
  updateGuest: (guestId: string, input: UpdateGuestInput) => Promise<void>;
  rotateInvite: (guestId: string) => Promise<void>;
  updateProvider: (providerId: string, input: UpdateProviderInput) => Promise<void>;
  updateBudgetItem: (itemId: string, input: UpdateBudgetItemInput) => Promise<void>;
  updateTimelineNode: (nodeId: string, input: UpdateTimelineNodeInput) => Promise<void>;
  moveTimelineNode: (nodeId: string, direction: 'up' | 'down') => Promise<void>;
  createBudgetItem: (input: Omit<NewBudgetItemInput, 'eventId'>) => Promise<void>;
  setBudgetItemAmount: (itemId: string, amount: number) => Promise<void>;
  deleteRecord: (table: DeletableTable, id: string) => Promise<void>;
}

const Ctx = createContext<LiveDB | null>(null);

async function currentWriter(): Promise<string | undefined> {
  const { data } = await supabase.auth.getSession();
  return data.session?.user?.id;
}

export function LiveProvider({ children }: { children: React.ReactNode }) {
  const storeEventId = useEventStore((s) => s.eventId);
  const [events, setEvents] = useState<EventModel[]>([]);
  const [guests, setGuests] = useState<LiveGuest[]>([]);
  const [providers, setProviders] = useState<LiveProviderRow[]>([]);
  const [gantt, setGantt] = useState<TNode[]>([]);
  const [budget, setBudget] = useState<LiveBudgetRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const eventId = storeEventId ?? events[0]?.id ?? null;

  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : String(e));
    setLoading(false);
  }, []);

  useEffect(() => {
    const sub = repo.observeEvents(database).subscribe({
      next: (rows) => {
        setEvents(rows);
        setLoading(false);
      },
      error: fail,
    });
    return () => sub.unsubscribe();
  }, [fail]);

  useEffect(() => {
    if (!eventId) {
      setGuests([]);
      setProviders([]);
      setGantt([]);
      setBudget([]);
      return;
    }
    const subs = [
      repo.observeGuests(database, eventId).subscribe({
        next: (rows) =>
          setGuests(rows.map((g) => ({
            id: g.id,
            full_name: g.fullName,
            phone: g.phone,
            rsvp_status: g.rsvp,
            tableId: g.tableId,
            dietary: g.dietary,
            inviteSlug: g.inviteSlug,
          }))),
        error: fail,
      }),
      repo.observeProviders(database, eventId).subscribe({
        next: (rows) =>
          setProviders(rows.map((p) => ({
            id: p.id,
            name: p.name,
            phone: p.phone,
            status: p.status,
            qr_token: p.qrToken,
            category: p.category,
          }))),
        error: fail,
      }),
      repo.observeTimeline(database, eventId).subscribe({
        next: (rows) =>
          setGantt(rows.map((n) => ({
            id: n.id,
            title: n.title,
            startsAt: n.startsAt,
            endsAt: n.endsAt,
          }))),
        error: fail,
      }),
      repo.observeBudget(database, eventId).subscribe({
        next: (rows) =>
          setBudget(rows.map((b) => ({
            id: b.id,
            concept: b.concept,
            amount: b.amount,
            taxRate: b.taxRate,
          }))),
        error: fail,
      }),
    ];
    return () => subs.forEach((s) => s.unsubscribe());
  }, [eventId, fail]);

  const assignTable = useCallback(async (guestId: string, tableId: string) => {
    await repo.assignGuestTable(database, guestId, tableId, await currentWriter());
  }, []);

  const unassignTable = useCallback(async (guestId: string) => {
    await repo.unassignGuestTable(database, guestId, await currentWriter());
  }, []);

  const assignTables = useCallback(async (assignments: { guestId: string; tableId: string }[]) => {
    await repo.assignGuestTables(database, assignments, await currentWriter());
  }, []);

  const confirmRsvp = useCallback(async (guestId: string) => {
    await repo.confirmGuestRsvp(database, guestId, await currentWriter());
  }, []);

  const advanceProvider = useCallback(async (providerId: string) => {
    await repo.advanceProvider(database, providerId, await currentWriter());
  }, []);

  const createEvent = useCallback(async (name: string, eventDate: Date) => {
    const { data } = await supabase.auth.getSession();
    const ownerId = data.session?.user?.id;
    if (!ownerId) throw new Error('Sesión requerida para crear un evento');
    await repo.createEvent(database, { ownerId, name, eventDate }, ownerId);
  }, []);

  const updateEvent = useCallback(async (eventId: string, input: UpdateEventInput) => {
    await repo.updateEvent(database, eventId, input, await currentWriter());
  }, []);

  const createGuest = useCallback(
    async (input: Omit<NewGuestInput, 'eventId'>) => {
      if (!eventId) throw new Error('Creá un evento antes de agregar invitados');
      await repo.createGuest(database, { eventId, ...input }, await currentWriter());
    },
    [eventId],
  );

  const importGuests = useCallback(
    async (rows: GuestImportRow[]) => {
      if (!eventId) throw new Error('Creá un evento antes de importar invitados');
      return repo.importGuests(database, eventId, rows, await currentWriter());
    },
    [eventId],
  );

  const updateGuest = useCallback(async (guestId: string, input: UpdateGuestInput) => {
    await repo.updateGuest(database, guestId, input, await currentWriter());
  }, []);

  const rotateInvite = useCallback(async (guestId: string) => {
    await repo.rotateGuestInviteSlug(database, guestId, await currentWriter());
  }, []);

  const createProvider = useCallback(
    async (input: Omit<NewProviderInput, 'eventId'>) => {
      if (!eventId) throw new Error('Creá un evento antes de agregar proveedores');
      await repo.createProvider(database, { eventId, ...input }, await currentWriter());
    },
    [eventId],
  );

  const updateProvider = useCallback(async (providerId: string, input: UpdateProviderInput) => {
    await repo.updateProvider(database, providerId, input, await currentWriter());
  }, []);

  const createTimelineNode = useCallback(
    async (input: Omit<NewTimelineNodeInput, 'eventId'>) => {
      if (!eventId) throw new Error('Creá un evento antes de agregar al cronograma');
      await repo.createTimelineNode(database, { eventId, ...input }, await currentWriter());
    },
    [eventId],
  );

  const updateTimelineNode = useCallback(
    async (nodeId: string, input: UpdateTimelineNodeInput) => {
      await repo.updateTimelineNode(database, nodeId, input, await currentWriter());
    },
    [],
  );

  const moveTimelineNode = useCallback(async (nodeId: string, direction: 'up' | 'down') => {
    await repo.moveTimelineNode(database, nodeId, direction, await currentWriter());
  }, []);

  const createBudgetItem = useCallback(
    async (input: Omit<NewBudgetItemInput, 'eventId'>) => {
      if (!eventId) throw new Error('Creá un evento antes de agregar ítems de presupuesto');
      await repo.createBudgetItem(database, { eventId, ...input }, await currentWriter());
    },
    [eventId],
  );

  const updateBudgetItem = useCallback(async (itemId: string, input: UpdateBudgetItemInput) => {
    await repo.updateBudgetItem(database, itemId, input, await currentWriter());
  }, []);

  const setBudgetItemAmount = useCallback(async (itemId: string, amount: number) => {
    await repo.setBudgetItemAmount(database, itemId, amount, await currentWriter());
  }, []);

  // HITO 14: borrado lógico desde la UI live. El repositorio decide tombstone vs
  // destrucción (registro nunca sincronizado) y el syncEngine propaga el soft
  // delete; nunca se emite un DELETE remoto.
  const deleteRecord = useCallback(async (table: DeletableTable, id: string) => {
    await repo.softDeleteRecord(database, table, id);
  }, []);

  const value = useMemo<LiveDB>(
    () => ({
      eventId,
      events,
      guests,
      providers,
      gantt,
      budget,
      loading,
      error,
      assignTable,
      unassignTable,
      assignTables,
      confirmRsvp,
      advanceProvider,
      createEvent,
      updateEvent,
      createGuest,
      importGuests,
      createProvider,
      createTimelineNode,
      updateGuest,
      rotateInvite,
      updateProvider,
      updateBudgetItem,
      updateTimelineNode,
      moveTimelineNode,
      createBudgetItem,
      setBudgetItemAmount,
      deleteRecord,
    }),
    [eventId, events, guests, providers, gantt, budget, loading, error, assignTable, unassignTable, assignTables, confirmRsvp, advanceProvider, createEvent, updateEvent, createGuest, importGuests, createProvider, createTimelineNode, updateGuest, rotateInvite, updateProvider, updateBudgetItem, updateTimelineNode, moveTimelineNode, createBudgetItem, setBudgetItemAmount, deleteRecord],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLiveDB(): LiveDB {
  const db = useContext(Ctx);
  if (!db) throw new Error('useLiveDB debe usarse dentro de <LiveProvider>');
  return db;
}
