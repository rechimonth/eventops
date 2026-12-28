import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { synchronize } from '@nozbe/watermelondb/sync';
import { schema } from '../src/db/watermelonSchema';
import {
  AuditLogModel,
  BudgetItemModel,
  EventModel,
  GuestModel,
  PaymentModel,
  ProviderModel,
  TimelineNodeModel,
} from '../src/db/models';
import { SYNC_TABLES, type RawRow } from '../src/sync/mapping';
import { buildTablePull } from '../src/sync/pullPlan';
import * as repo from '../src/db/repository';

// HITO 87: borrar un evento cascadea a sus hijos, con WatermelonDB real.
//
// Lo que no se puede probar con funciones puras: que `softDeleteEvent` deje a
// TODOS los hijos como tombstone (o destruidos si nunca se sincronizaron) y que
// el push siguiente los entregue en `deleted`, no como upsert.
//
// Corre con --forceExit (LokiJS deja un temporizador vivo), igual que el resto
// de las suites .wm.

const TIMESTAMP = 6000;

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `event-delete-${Math.random()}`,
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

type Pushed = Record<
  string,
  { created?: RawRow[]; updated?: RawRow[]; deleted?: string[] }
>;

/** `synchronize` real con pull vacío y push capturado. */
async function runSync(db: Database): Promise<Pushed> {
  const changes: Record<string, unknown> = {};
  for (const table of SYNC_TABLES) {
    changes[table] = await buildTablePull(table, [], {
      fetchLocalIds: () => db.get(table).query().fetchIds(),
      fetchDeletedIds: () => db.adapter.getDeletedRecords(table),
    });
  }
  let pushed: Pushed = {};
  await synchronize({
    database: db,
    pullChanges: async () => ({ changes, timestamp: TIMESTAMP }) as never,
    pushChanges: async ({ changes: outgoing }) => {
      pushed = outgoing as unknown as Pushed;
    },
  });
  return pushed;
}

function statusOf(record: { _raw: unknown }): string {
  return (record._raw as { _status?: string })._status ?? '';
}

interface Seeded {
  eventId: string;
  guestId: string;
  providerId: string;
  budgetId: string;
  nodeId: string;
}

/** Crea un evento con un hijo de cada tabla y los sincroniza (pasan a `synced`). */
async function seedSyncedEvent(db: Database): Promise<Seeded> {
  const ev = await repo.createEvent(
    db,
    { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) },
    'u1',
  );
  const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' }, 'u1');
  const provider = await repo.createProvider(
    db,
    { eventId: ev.id, name: 'Foto', category: 'Foto' },
    'u1',
  );
  const budget = await repo.createBudgetItem(
    db,
    { eventId: ev.id, concept: 'Salón', amount: 1000 },
    'u1',
  );
  const node = await repo.createTimelineNode(
    db,
    { eventId: ev.id, title: 'Montaje', startsAt: 1000, endsAt: 2000 },
    'u1',
  );

  await runSync(db);
  for (const [table, id] of [
    ['events', ev.id],
    ['guests', guest.id],
    ['providers', provider.id],
    ['budget_items', budget.id],
    ['timeline_nodes', node.id],
  ] as const) {
    expect(statusOf(await db.get(table).find(id))).toBe('synced');
  }

  return {
    eventId: ev.id,
    guestId: guest.id,
    providerId: provider.id,
    budgetId: budget.id,
    nodeId: node.id,
  };
}

describe('HITO 87: borrado de un evento con cascada local', () => {
  test('marca el evento y sus hijos como tombstone y los empuja en deleted', async () => {
    const db = makeDb();
    const ids = await seedSyncedEvent(db);

    await repo.softDeleteEvent(db, ids.eventId);

    for (const [table, id] of [
      ['events', ids.eventId],
      ['guests', ids.guestId],
      ['providers', ids.providerId],
      ['budget_items', ids.budgetId],
      ['timeline_nodes', ids.nodeId],
    ] as const) {
      expect(statusOf(await db.get(table).find(id))).toBe('deleted');
    }
    expect(await db.get('events').query().fetch()).toHaveLength(0);
    expect(await db.get('guests').query().fetch()).toHaveLength(0);

    const pushed = await runSync(db);
    expect(pushed.events.deleted).toContain(ids.eventId);
    expect(pushed.guests.deleted).toContain(ids.guestId);
    expect(pushed.providers.deleted).toContain(ids.providerId);
    expect(pushed.budget_items.deleted).toContain(ids.budgetId);
    expect(pushed.timeline_nodes.deleted).toContain(ids.nodeId);
    // Nunca como upsert.
    expect((pushed.guests.created ?? []).map((r) => r.id)).not.toContain(ids.guestId);
    expect((pushed.guests.updated ?? []).map((r) => r.id)).not.toContain(ids.guestId);
  });

  test('destroy los hijos nunca sincronizados en vez de encolarlos', async () => {
    const db = makeDb();
    const ids = await seedSyncedEvent(db);
    const offline = await repo.createGuest(
      db,
      { eventId: ids.eventId, fullName: 'Creado sin conexión' },
      'u1',
    );
    expect(statusOf(await db.get('guests').find(offline.id))).toBe('created');

    await repo.softDeleteEvent(db, ids.eventId);

    // No queda fila ni tombstone: nunca existió en el servidor.
    await expect(db.get('guests').find(offline.id)).rejects.toBeTruthy();
    expect(await db.adapter.getDeletedRecords('guests')).not.toContain(offline.id);

    const pushed = await runSync(db);
    expect(pushed.guests.deleted ?? []).not.toContain(offline.id);
    expect((pushed.guests.created ?? []).map((r) => r.id)).not.toContain(offline.id);
  });

  test('un evento creado sin conexión se destruye con toda su descendencia', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Offline', eventDate: new Date(1000) },
      'u1',
    );
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' }, 'u1');

    await repo.softDeleteEvent(db, ev.id);

    expect(await db.get('events').query().fetch()).toHaveLength(0);
    expect(await db.get('guests').query().fetch()).toHaveLength(0);
    expect(await db.adapter.getDeletedRecords('events')).not.toContain(ev.id);
    expect(await db.adapter.getDeletedRecords('guests')).not.toContain(guest.id);
  });

  test('no toca los hijos de otro evento', async () => {
    const db = makeDb();
    const ids = await seedSyncedEvent(db);
    const other = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Otro', eventDate: new Date(2000) },
      'u1',
    );
    const otherGuest = await repo.createGuest(db, { eventId: other.id, fullName: 'Beto' }, 'u1');
    await runSync(db);

    await repo.softDeleteEvent(db, ids.eventId);

    const survivor = await db.get<GuestModel>('guests').find(otherGuest.id);
    expect(statusOf(survivor)).toBe('synced');
    expect(await db.get('guests').query().fetch()).toHaveLength(1);
  });

  test('softDeleteRecord("events") usa la cascada y es idempotente', async () => {
    const db = makeDb();
    const ids = await seedSyncedEvent(db);

    await repo.softDeleteRecord(db, 'events', ids.eventId);
    expect(statusOf(await db.get('guests').find(ids.guestId))).toBe('deleted');

    // Repetir no falla ni resucita nada.
    await expect(repo.softDeleteEvent(db, ids.eventId)).resolves.toBeUndefined();
    expect(statusOf(await db.get('guests').find(ids.guestId))).toBe('deleted');
  });

  test('borrar un evento inexistente es un no-op', async () => {
    const db = makeDb();
    await expect(
      repo.softDeleteEvent(db, '00000000-0000-4000-8000-000000000000'),
    ).resolves.toBeUndefined();
    expect(await db.get('events').query().fetch()).toHaveLength(0);
  });
});
