import { Database, Model, Q } from '@nozbe/watermelondb';
import type { Observable } from 'rxjs';
import { newUuid } from '../lib/uuid';
import { nextProviderStatus } from '../logistics/dispatch';
import {
  BudgetItemModel,
  EventModel,
  GuestModel,
  ProviderModel,
  TimelineNodeModel,
} from './models';

// HITO 11: capa de datos local-first.
// La UI lee y escribe SIEMPRE contra WatermelonDB; el motor de sync (syncEngine)
// empuja/trae después. Recibe `Database` por parámetro (DI) para poder probarse
// con un adaptador LokiJS real, sin el singleton de producción.
//
// Reglas de escritura:
// - id = UUID v4 (columna `uuid` en Postgres).
// - last_write_at = Date.now() (reloj LWW) y last_writer = auth.uid().
// - Borrado = tombstone local (markAsDeleted) para que el sync lo propague como
//   soft delete; un registro nunca sincronizado se destruye directamente.

const now = () => Date.now();

export function observeEvents(db: Database): Observable<EventModel[]> {
  return db.get<EventModel>('events').query(Q.where('is_deleted', false)).observe();
}

export function observeGuests(db: Database, eventId: string): Observable<GuestModel[]> {
  return db
    .get<GuestModel>('guests')
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false))
    .observe();
}

export function observeProviders(db: Database, eventId: string): Observable<ProviderModel[]> {
  return db
    .get<ProviderModel>('providers')
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false))
    .observe();
}

export function observeTimeline(db: Database, eventId: string): Observable<TimelineNodeModel[]> {
  return db
    .get<TimelineNodeModel>('timeline_nodes')
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false), Q.sortBy('sort_order'))
    .observe();
}

export function observeBudget(db: Database, eventId: string): Observable<BudgetItemModel[]> {
  return db
    .get<BudgetItemModel>('budget_items')
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false))
    .observe();
}

export interface NewEventInput {
  ownerId: string;
  name: string;
  eventDate: Date;
  mode?: 'zen' | 'mission' | 'kiosk';
  venue?: string;
  guestCount?: number;
}

export async function createEvent(db: Database, input: NewEventInput, writer?: string): Promise<EventModel> {
  const events = db.get<EventModel>('events');
  return db.write(async () =>
    events.create((e) => {
      e._raw.id = newUuid();
      e.ownerId = input.ownerId;
      e.name = input.name;
      e.eventDate = input.eventDate;
      if (input.venue !== undefined) e.venue = input.venue;
      e.mode = input.mode ?? 'zen';
      e.guestCount = input.guestCount ?? 0;
      e.isDeleted = false;
      e.lastWriteAt = now();
      if (writer !== undefined) e.lastWriter = writer;
    }),
  );
}

export interface NewGuestInput {
  eventId: string;
  fullName: string;
  phone?: string;
  dietary?: string;
  tableId?: string;
  source?: 'contacts' | 'manual' | 'whatsapp';
}

export async function createGuest(db: Database, input: NewGuestInput, writer?: string): Promise<GuestModel> {
  const guests = db.get<GuestModel>('guests');
  return db.write(async () =>
    guests.create((g) => {
      g._raw.id = newUuid();
      g.eventId = input.eventId;
      g.fullName = input.fullName;
      if (input.phone !== undefined) g.phone = input.phone;
      if (input.dietary !== undefined) g.dietary = input.dietary;
      if (input.tableId !== undefined) g.tableId = input.tableId;
      g.source = input.source ?? 'manual';
      g.rsvp = 'pending';
      g.isDeleted = false;
      g.lastWriteAt = now();
      if (writer !== undefined) g.lastWriter = writer;
    }),
  );
}

export async function assignGuestTable(
  db: Database,
  guestId: string,
  tableId: string,
): Promise<GuestModel> {
  const guest = await db.get<GuestModel>('guests').find(guestId);
  return db.write(async () =>
    guest.update((g) => {
      g.tableId = tableId;
      g.lastWriteAt = now();
    }),
  );
}

export async function confirmGuestRsvp(db: Database, guestId: string): Promise<GuestModel> {
  const guest = await db.get<GuestModel>('guests').find(guestId);
  return db.write(async () =>
    guest.update((g) => {
      g.rsvp = 'confirmed';
      g.lastWriteAt = now();
    }),
  );
}

export async function advanceProvider(db: Database, providerId: string): Promise<ProviderModel> {
  const provider = await db.get<ProviderModel>('providers').find(providerId);
  const next = nextProviderStatus(provider.status);
  if (next === provider.status) return provider;
  return db.write(async () =>
    provider.update((p) => {
      p.status = next;
      p.lastWriteAt = now();
    }),
  );
}

export async function setBudgetItemAmount(
  db: Database,
  itemId: string,
  amount: number,
): Promise<BudgetItemModel> {
  const item = await db.get<BudgetItemModel>('budget_items').find(itemId);
  return db.write(async () =>
    item.update((b) => {
      b.amount = amount;
      b.lastWriteAt = now();
    }),
  );
}

/**
 * Borrado lógico local. Un registro ya sincronizado se marca como tombstone para
 * que el push lo propague (soft delete). Uno nunca sincronizado se destruye:
 * WatermelonDB no permite `markAsDeleted` sobre `_status === 'created'`.
 */
export async function softDeleteRecord(db: Database, table: string, id: string): Promise<void> {
  const record = await db.get<Model>(table).find(id);
  if (record._raw._status === 'created') {
    await db.write(async () => record.destroyPermanently());
    return;
  }
  await db.write(async () => record.markAsDeleted());
}
