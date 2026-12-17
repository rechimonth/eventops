import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { synchronize } from '@nozbe/watermelondb/sync';
import { schema } from '../src/db/watermelonSchema';
import {
  EventModel,
  GuestModel,
  ProviderModel,
  BudgetItemModel,
  TimelineNodeModel,
} from '../src/db/models';
import { SYNC_TABLES, splitRemoteRows, type RawRow } from '../src/sync/mapping';
import { buildTablePull, type PullLocalState } from '../src/sync/pullPlan';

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
    modelClasses: [EventModel, GuestModel, ProviderModel, BudgetItemModel, TimelineNodeModel],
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

async function runSync(db: Database, withTombstones: boolean) {
  let pushed: Record<string, { created?: RawRow[]; updated?: RawRow[]; deleted?: string[] }> | null =
    null;
  const pull = await pullAll(db, { events: [aliveRemote('e1')] }, withTombstones);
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
