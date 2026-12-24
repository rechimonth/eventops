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
import { normalizeTaxRate } from '../logistics/budget';
import { useEventStore } from '../store/useEventStore';
import { supabase } from '../lib/supabase';
import { isEventRole, type EventRole } from '../lib/team';
import { loadMembersSnapshot } from '../lib/membersCache';
import { classifySyncError } from '../sync/syncErrors';
import { fieldEncryptionReady, restoreFieldEncryptionRecoveryCode } from '../db/keyStore';
import { findExistingEncryptedData } from '../db/keyRecoveryGuard';
import { sealExistingRows } from '../db/sealExisting';
import AsyncStorage from '@react-native-async-storage/async-storage';

// HITO 11: proveedor de datos LIVE. Misma forma que MockProvider pero respaldado
// por WatermelonDB: la UI lee/escribe local (offline-first) y el syncEngine
// reconcilia con Supabase. Si la DB local no está lista, `error` lo expone en vez
// de mostrar una pantalla vacía silenciosa.

export interface LiveGuest {
  id: string;
  full_name: string;
  phone?: string;
  rsvp_status: string;
  tableId?: string;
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
  eventRole: EventRole | null;
  roleLoading: boolean;
  storageReady: boolean;
  storageError: string | null;
  events: EventModel[];
  guests: LiveGuest[];
  providers: LiveProviderRow[];
  gantt: TNode[];
  budget: LiveBudgetRow[];
  loading: boolean;
  error: string | null;
  assignTable: (guestId: string, tableId: string) => Promise<void>;
  confirmRsvp: (guestId: string) => Promise<void>;
  advanceProvider: (providerId: string) => Promise<void>;
  createEvent: (name: string, eventDate: Date) => Promise<void>;
  updateEvent: (eventId: string, input: UpdateEventInput) => Promise<void>;
  createGuest: (input: Omit<NewGuestInput, 'eventId'>) => Promise<void>;
  createProvider: (input: Omit<NewProviderInput, 'eventId'>) => Promise<void>;
  createTimelineNode: (input: Omit<NewTimelineNodeInput, 'eventId'>) => Promise<void>;
  updateGuest: (guestId: string, input: UpdateGuestInput) => Promise<void>;
  updateProvider: (providerId: string, input: UpdateProviderInput) => Promise<void>;
  updateBudgetItem: (itemId: string, input: UpdateBudgetItemInput) => Promise<void>;
  updateTimelineNode: (nodeId: string, input: UpdateTimelineNodeInput) => Promise<void>;
  moveTimelineNode: (nodeId: string, direction: 'up' | 'down') => Promise<void>;
  createBudgetItem: (input: Omit<NewBudgetItemInput, 'eventId'>) => Promise<void>;
  setBudgetItemAmount: (itemId: string, amount: number) => Promise<void>;
  deleteRecord: (table: DeletableTable, id: string) => Promise<void>;
  restoreEncryptionKey: (recoveryCode: string) => Promise<void>;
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
  const [eventRole, setEventRole] = useState<EventRole | null>(null);
  const [roleLoading, setRoleLoading] = useState(false);
  const [storageReady, setStorageReady] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void fieldEncryptionReady().then((state) => {
      if (!active) return;
      setStorageReady(true);
      if (state.status !== 'enabled') {
        const recoveryMessage = state.status === 'recovery_required'
          ? 'Hay datos cifrados y falta la clave original. No se generó otra clave para evitar volverlos irrecuperables.'
          : 'Los datos reales no se leerán ni escribirán sin cifrado local disponible.';
        setStorageError(
          `MODO LIVE BLOQUEADO: el cifrado local no está disponible (${state.status}). ${state.message ?? recoveryMessage}`.trim(),
        );
        setLoading(false);
        return;
      }
      setStorageError(null);
    }).catch((cause) => {
      if (!active) return;
      setStorageReady(true);
      setStorageError(
        `MODO LIVE BLOQUEADO: no se pudo inicializar el cifrado local. ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);

  const eventId = storeEventId ?? events[0]?.id ?? null;

  useEffect(() => {
    let active = true;
    setEventRole(null);
    useEventStore.getState().setRole('invitado');
    setRoleLoading(Boolean(eventId) && storageReady && !storageError);
    if (!storageReady || storageError) {
      setRoleLoading(false);
      return () => {
        active = false;
      };
    }
    if (!eventId) {
      useEventStore.getState().setRole('invitado');
      setRoleLoading(false);
      return () => {
        active = false;
      };
    }

    void (async () => {
      try {
        // El rol se lee desde la función SECURITY DEFINER protegida por auth.uid().
        // Nunca inferimos el rol a partir de que exista una sesión.
        const { data, error: roleError } = await supabase.rpc('event_role', { ev: eventId });
        if (roleError) throw roleError;
        if (!isEventRole(data)) {
          throw new Error('No tenés permisos para acceder a este evento');
        }
        if (!active) return;
        setEventRole(data);
        // La capa visual recibe un rol conservador para las vistas Info Diet.
        // El backend/RLS sigue siendo la fuente de autorización definitiva.
        useEventStore.getState().setRole(data === 'staff' ? 'proveedor' : 'organizador');
      } catch (e) {
        if (!active) return;
        // Si solo falla la red, conserva el rol previamente validado para este
        // usuario/evento. Si no hay snapshot, degrada a lectura hasta reconectar.
        if (classifySyncError(e).kind === 'offline') {
          try {
            const { data } = await supabase.auth.getSession();
            const userId = data.session?.user?.id;
            const localEvent = events.find((event) => event.id === eventId);
            const snapshot = await loadMembersSnapshot(eventId);
            const cachedMember = snapshot?.members.find((member) => member.userId === userId);
            const offlineRole: EventRole = localEvent?.ownerId === userId
              ? 'owner'
              : cachedMember?.role ?? 'staff';
            if (!active) return;
            setEventRole(offlineRole);
            useEventStore.getState().setRole(offlineRole === 'staff' ? 'proveedor' : 'organizador');
            return;
          } catch {
            // El acceso local sigue siendo de solo lectura si no puede leerse
            // la caché de permisos; nunca se asume owner/manager.
            if (!active) return;
            setEventRole('staff');
            useEventStore.getState().setRole('proveedor');
            return;
          }
        }
        setEventRole(null);
        useEventStore.getState().setRole('invitado');
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (active) setRoleLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [eventId, events, storageReady, storageError]);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : String(e));
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!storageReady || storageError) {
      setLoading(false);
      return;
    }
    const sub = repo.observeEvents(database).subscribe({
      next: (rows) => {
        setEvents(rows);
        setLoading(false);
      },
      error: fail,
    });
    return () => sub.unsubscribe();
  }, [fail, storageReady, storageError]);

  useEffect(() => {
    if (!storageReady || storageError) {
      setGuests([]);
      setProviders([]);
      setGantt([]);
      setBudget([]);
      return;
    }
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
            taxRate: normalizeTaxRate(b.taxRate),
          }))),
        error: fail,
      }),
    ];
    return () => subs.forEach((s) => s.unsubscribe());
  }, [eventId, fail, storageReady, storageError]);

  const assignTable = useCallback(async (guestId: string, tableId: string) => {
    await repo.assignGuestTable(database, guestId, tableId, await currentWriter());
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

  const updateGuest = useCallback(async (guestId: string, input: UpdateGuestInput) => {
    await repo.updateGuest(database, guestId, input, await currentWriter());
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

  const restoreEncryptionKey = useCallback(async (recoveryCode: string) => {
    const { withExclusiveLocalMaintenance } = await import('../db/localBackup');
    await withExclusiveLocalMaintenance(async () => {
      const { data } = await supabase.auth.getSession();
      const userId = data.session?.user?.id;
      if (!userId) throw new Error('Sesión requerida para recuperar la clave local.');
      const { assertLocalEventsOwnedBy } = await import('../db/localBackup');
      await assertLocalEventsOwnedBy(database, userId);

      const restored = await restoreFieldEncryptionRecoveryCode(recoveryCode, {
        probeExistingEncryptedData: () => findExistingEncryptedData(database, AsyncStorage),
      });
      if (restored.status !== 'enabled') {
        throw new Error(restored.message ?? 'No se pudo restaurar la clave local');
      }

      const sealed = await sealExistingRows(database, { store: AsyncStorage, force: true });
      if (sealed.failed > 0) {
        throw new Error(
          `La clave se restauró, pero no se pudieron cifrar ${sealed.failed} registros legacy. No cierres la app y conservá el código de recuperación.`,
        );
      }
    });

    setError(null);
    setLoading(true);
    setStorageReady(true);
    setStorageError(null);
  }, []);

  const value = useMemo<LiveDB>(
    () => ({
      eventId,
      eventRole,
      roleLoading,
      storageReady,
      storageError,
      events,
      guests,
      providers,
      gantt,
      budget,
      loading,
      error,
      assignTable,
      confirmRsvp,
      advanceProvider,
      createEvent,
      updateEvent,
      createGuest,
      createProvider,
      createTimelineNode,
      updateGuest,
      updateProvider,
      updateBudgetItem,
      updateTimelineNode,
      moveTimelineNode,
      createBudgetItem,
      setBudgetItemAmount,
      deleteRecord,
      restoreEncryptionKey,
    }),
    [eventId, eventRole, roleLoading, storageReady, storageError, events, guests, providers, gantt, budget, loading, error, assignTable, confirmRsvp, advanceProvider, createEvent, updateEvent, createGuest, createProvider, createTimelineNode, updateGuest, updateProvider, updateBudgetItem, updateTimelineNode, moveTimelineNode, createBudgetItem, setBudgetItemAmount, deleteRecord, restoreEncryptionKey],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLiveDB(): LiveDB {
  const db = useContext(Ctx);
  if (!db) throw new Error('useLiveDB debe usarse dentro de <LiveProvider>');
  return db;
}
