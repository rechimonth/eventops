import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { synchronize } from '@nozbe/watermelondb/sync';
import { schema } from '../src/db/watermelonSchema';
import {
  AuditLogModel,
  PaymentModel,
  EventModel,
  GuestModel,
  ProviderModel,
  BudgetItemModel,
  TimelineNodeModel,
} from '../src/db/models';
import { SYNC_TABLES, localToRemote, splitRemoteRows, type RawRow } from '../src/sync/mapping';
import { buildTablePull, type PullLocalState } from '../src/sync/pullPlan';
import * as repo from '../src/db/repository';

// Prueba de integración con WatermelonDB real (LokiJS) y el `synchronize` real.
// LokiJS deja un temporizador vivo, por eso la suite corre con --forceExit
// (`npm run test:sync:wm`).

const TIMESTAMP = 6000;

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `wm-${Math.random()}`,
      schema,
      useWebWorker: false,
      useIncrementalIndexedDB: false,
    }),
    modelClasses: [
      EventModel,
      GuestModel,
      ProviderModel,
      BudgetItemModel,
      TimelineNodeModel,
      AuditLogModel,
      PaymentModel,
    ],
  });
}

function localState(db: Database, table: (typeof SYNC_TABLES)[number]): PullLocalState {
  return {
    fetchLocalIds: () => db.get(table).query().fetchIds(),
    fetchDeletedIds: () => db.adapter.getDeletedRecords(table),
  };
}

async function pullAll(
  db: Database,
  rowsByTable: Partial<Record<string, RawRow[]>>,
  withTombstones: boolean,
) {
  const changes: Record<string, unknown> = {};
  for (const table of SYNC_TABLES) {
    const rows = rowsByTable[table] ?? [];
    if (withTombstones) {
      changes[table] = await buildTablePull(table, rows, localState(db, table));
    } else {
      // Comportamiento anterior: los borrados locales no se consultan aparte.
      const localIds = new Set((await db.get(table).query().fetchIds()).map(String));
      changes[table] = splitRemoteRows(table, rows, localIds);
    }
  }
  return { changes, timestamp: TIMESTAMP };
}

async function seedDeletedEvent(db: Database) {
  const events = db.get<EventModel>('events');
  const created = await db.write(async () =>
    events.create((e) => {
      e._raw.id = 'e1';
      e.ownerId = 'u1';
      e.name = 'Boda';
      e.eventDate = new Date(1000);
      e.mode = 'planning';
      e.guestCount = 0;
      e.isDeleted = false;
      e.lastWriteAt = 5000;
    }),
  );
  await db.write(async () => {
    await created.markAsDeleted();
  });
}

const aliveRemote = (id: string): RawRow => ({
  id,
  owner_id: 'u1',
  name: 'Boda editada',
  event_date: 1000,
  mode: 'planning',
  guest_count: 0,
  is_deleted: false,
  last_write_at: 9000,
  created_at: 1000,
  updated_at: 9000,
});

async function runSync(
  db: Database,
  withTombstones: boolean,
  rowsByTable: Partial<Record<string, RawRow[]>> = { events: [aliveRemote('e1')] },
) {
  let pushed: Record<string, { created?: RawRow[]; updated?: RawRow[]; deleted?: string[] }> | null =
    null;
  const pull = await pullAll(db, rowsByTable, withTombstones);
  await synchronize({
    database: db,
    pullChanges: async () => pull as never,
    pushChanges: async ({ changes }) => {
      pushed = changes as never;
    },
  });
  return pushed as unknown as Record<
    string,
    { created?: RawRow[]; updated?: RawRow[]; deleted?: string[] }
  >;
}

describe('synchronize con borrados locales pendientes', () => {
  test('el pull no resucita un borrado local: se propaga al remoto', async () => {
    const db = makeDb();
    await seedDeletedEvent(db);
    expect(await db.adapter.getDeletedRecords('events')).toEqual(['e1']);

    const pushed = await runSync(db, true);

    // El registro borrado no reaparece en la UI.
    expect(await db.get('events').query().fetch()).toHaveLength(0);
    // Y el borrado se envía al remoto (nunca como created/updated).
    expect(pushed.events.deleted).toContain('e1');
    expect((pushed.events.created ?? []).map((r) => r.id)).not.toContain('e1');
    expect((pushed.events.updated ?? []).map((r) => r.id)).not.toContain('e1');
  });

  test('control negativo: sin tombstones el borrado se pierde (regresión)', async () => {
    const db = makeDb();
    await seedDeletedEvent(db);

    const pushed = await runSync(db, false);

    // Reproduce el defecto: la fila vuelve como viva (y ya marcada como
    // sincronizada, así que ni siquiera se empuja el borrado).
    const visible = await db.get('events').query().fetch();
    expect(visible.map((r) => r.id)).toEqual(['e1']);
    expect(pushed?.events?.deleted ?? []).toHaveLength(0);
  });

  test('un tombstone remoto borra el registro local', async () => {
    const db = makeDb();
    const events = db.get<EventModel>('events');
    await db.write(async () =>
      events.create((e) => {
        e._raw.id = 'e2';
        e.ownerId = 'u1';
        e.name = 'Cumple';
        e.eventDate = new Date(1000);
        e.mode = 'planning';
        e.guestCount = 0;
        e.isDeleted = false;
        e.lastWriteAt = 5000;
      }),
    );

    const pull = await pullAll(db, { events: [{ id: 'e2', is_deleted: true, updated_at: 9000 }] }, true);
    await synchronize({
      database: db,
      pullChanges: async () => pull as never,
      pushChanges: async () => {},
    });

    expect(await db.get('events').query().fetch()).toHaveLength(0);
  });
});

describe('altas de la UI live llegan al push del motor', () => {
  test('invitado e ítem de presupuesto creados por el repositorio se empujan', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) }, 'u1');
    await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana', phone: '+54911' }, 'u1');
    const item = await repo.createBudgetItem(
      db,
      { eventId: ev.id, concept: 'Salón', amount: 1000 },
      'u1',
    );

    const pushed = await runSync(db, true);

    const guests = pushed.guests?.created ?? [];
    expect(guests).toHaveLength(1);
    expect(guests[0]).toMatchObject({
      event_id: ev.id,
      full_name: 'Ana',
      phone: '+54911',
      rsvp_status: 'pending',
      is_deleted: false,
      last_writer: 'u1',
    });

    const budget = pushed.budget_items?.created ?? [];
    expect(budget).toHaveLength(1);
    expect(budget[0]).toMatchObject({
      id: item.id,
      event_id: ev.id,
      concept: 'Salón',
      amount: 1000,
      tax_rate: 0.21,
      is_deleted: false,
      last_writer: 'u1',
    });
    expect(typeof localToRemote('budget_items', budget[0]).created_at).toBe('string');
    expect(typeof localToRemote('budget_items', budget[0]).updated_at).toBe('string');
  });

  test('el borrado lógico de un invitado ya sincronizado viaja como deleted', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) }, 'u1');
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' }, 'u1');

    // Primer sync: la fila creada se empuja y Watermelon la marca 'synced'.
    const first = await runSync(db, true);
    expect(first.guests.created ?? []).toHaveLength(1);
    expect(first.guests.created?.[0].id).toBe(guest.id);

    // Borrado lógico desde la UI live (ya no es 'created': tombstone).
    await repo.softDeleteRecord(db, 'guests', guest.id);
    expect(await db.get('guests').query().fetch()).toHaveLength(0);
    expect(await db.adapter.getDeletedRecords('guests')).toContain(guest.id);

    // El remoto todavía la trae viva y más nueva: el tombstone local debe ganar.
    const remoteAlive: RawRow = {
      id: guest.id,
      event_id: ev.id,
      full_name: 'Ana (editada en otro dispositivo)',
      rsvp_status: 'confirmed',
      is_deleted: false,
      last_write_at: 9_000_000,
      updated_at: 9_000_000,
    };
    const second = await runSync(db, true, {
      events: [aliveRemote('e1')],
      guests: [remoteAlive],
    });

    // No resucita en local y se propaga como soft delete, nunca como upsert.
    expect(await db.get('guests').query().fetch()).toHaveLength(0);
    expect(second.guests.deleted).toContain(guest.id);
    expect((second.guests.created ?? []).map((r) => r.id)).not.toContain(guest.id);
    expect((second.guests.updated ?? []).map((r) => r.id)).not.toContain(guest.id);
  });

  test('un nodo editado se empuja como updated, nunca como created', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) }, 'u1');
    const node = await repo.createTimelineNode(
      db,
      { eventId: ev.id, title: 'Montaje', startsAt: 1000, endsAt: 2000 },
      'u1',
    );

    // Primer sync: el nodo nace como created y queda 'synced' en local.
    const first = await runSync(db, true);
    expect((first.timeline_nodes?.created ?? []).map((r) => r.id)).toContain(node.id);

    await repo.updateTimelineNode(
      db,
      node.id,
      { title: 'Montaje general', endsAt: 3000 },
      'u2',
    );

    const second = await runSync(db, true);
    const updated = second.timeline_nodes?.updated ?? [];
    expect(updated.map((r) => r.id)).toContain(node.id);
    expect(updated[0]).toMatchObject({
      id: node.id,
      event_id: ev.id,
      title: 'Montaje general',
      starts_at: 1000,
      ends_at: 3000,
      last_writer: 'u2',
      is_deleted: false,
    });
    // La edición no debe reenviarse como alta.
    expect((second.timeline_nodes?.created ?? []).map((r) => r.id)).not.toContain(node.id);
  });

  test('invitado, proveedor e ítem editados se empujan como updated', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) }, 'u1');
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana', phone: '+54911' }, 'u1');
    const provider = await repo.createProvider(
      db,
      { eventId: ev.id, name: 'Foto Luz', category: 'Fotografía' },
      'u1',
    );
    const item = await repo.createBudgetItem(db, { eventId: ev.id, concept: 'Salón', amount: 100 }, 'u1');

    // Primer sync: nacen como created y quedan 'synced' en local.
    const first = await runSync(db, true);
    expect((first.guests?.created ?? []).map((r) => r.id)).toContain(guest.id);
    expect((first.providers?.created ?? []).map((r) => r.id)).toContain(provider.id);
    expect((first.budget_items?.created ?? []).map((r) => r.id)).toContain(item.id);

    await repo.updateGuest(db, guest.id, { fullName: 'Ana Gómez', phone: '+54922' }, 'u2');
    await repo.updateProvider(db, provider.id, { name: 'Foto Norte', category: 'Foto' }, 'u2');
    await repo.updateBudgetItem(db, item.id, { concept: 'Salón principal', taxRate: 0.105 }, 'u2');

    const second = await runSync(db, true);

    expect(second.guests?.updated ?? []).toEqual([
      expect.objectContaining({ id: guest.id, full_name: 'Ana Gómez', phone: '+54922', last_writer: 'u2' }),
    ]);
    expect(second.providers?.updated ?? []).toEqual([
      expect.objectContaining({ id: provider.id, name: 'Foto Norte', category: 'Foto', last_writer: 'u2' }),
    ]);
    expect(second.budget_items?.updated ?? []).toEqual([
      expect.objectContaining({ id: item.id, concept: 'Salón principal', amount: 100, tax_rate: 0.105, last_writer: 'u2' }),
    ]);

    // Ninguna edición se reenvía como alta.
    for (const table of ['guests', 'providers', 'budget_items'] as const) {
      expect((second[table]?.created ?? []).map((r) => r.id)).toEqual([]);
    }
  });

  test('evento raíz editado se empuja como updated con nombre, fecha y venue nuevos', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) },
      'u1',
    );

    const first = await runSync(db, true);
    expect((first.events?.created ?? []).map((r) => r.id)).toContain(ev.id);

    const newDate = new Date(2027, 4, 15, 12);
    await repo.updateEvent(
      db,
      ev.id,
      { name: 'Boda 2027', eventDate: newDate, venue: 'Estancia La Paz' },
      'u2',
    );

    const second = await runSync(db, true);

    expect(second.events?.updated ?? []).toEqual([
      expect.objectContaining({
        id: ev.id,
        name: 'Boda 2027',
        event_date: newDate.getTime(),
        venue: 'Estancia La Paz',
        last_writer: 'u2',
        is_deleted: false,
      }),
    ]);
    expect((second.events?.created ?? []).map((r) => r.id)).not.toContain(ev.id);
  });

  test('las coordenadas del venue viajan en el push y se limpian como null', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) },
      'u1',
    );
    const first = await runSync(db, true);
    expect((first.events?.created ?? []).map((r) => r.id)).toContain(ev.id);

    await repo.updateEvent(db, ev.id, { venueLat: -34.9011, venueLng: -56.1645 }, 'u2');
    const pushed = await runSync(db, true);
    const updated = (pushed.events?.updated ?? []).find((r) => r.id === ev.id);
    expect(updated).toEqual(
      expect.objectContaining({ id: ev.id, venue_lat: -34.9011, venue_lng: -56.1645 }),
    );

    await repo.updateEvent(db, ev.id, { venueLat: null, venueLng: null }, 'u2');
    const cleared = await runSync(db, true);
    const after = (cleared.events?.updated ?? []).find((r) => r.id === ev.id);
    expect(after).toEqual(expect.objectContaining({ id: ev.id, venue_lat: null, venue_lng: null }));
  });

  test('el invite_slug del invitado viaja en el push', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) }, 'u1');
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' }, 'u1');

    const pushed = await runSync(db, true);
    const created = (pushed.guests.created ?? []).find((r) => r.id === guest.id);

    expect(created).toBeDefined();
    expect(created?.invite_slug).toBe(guest.inviteSlug);
    expect(created?.invite_slug).toMatch(/^[0-9a-f]{32}$/);
  });
});
