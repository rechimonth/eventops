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
import * as repo from '../src/db/repository';
import { createConflictCollector } from '../src/sync/conflicts';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 85: prueba de integración con WatermelonDB real. Comprueba que el hook
// `conflictResolver` que usa el motor captura un conflicto de pull real y que
// NO cambia el comportamiento: la columna editada localmente gana y la fila se
// empuja; las columnas que el usuario no tocó se toman de la versión remota.
// LokiJS deja un temporizador vivo; corre con --forceExit (test:sync:wm).

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `wm-conflicts-${Math.random()}`,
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

const emptyEvents = { events: { created: [], updated: [], deleted: [] } };

const remoteEvent = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  owner_id: 'u1',
  name: 'Boda remota',
  event_date: 1000,
  venue: 'Salón remoto',
  mode: 'planning',
  guest_count: 5,
  is_deleted: false,
  last_write_at: 9000,
  created_at: 1000,
  updated_at: 9000,
  ...overrides,
});

/** Primera sync con pull vacío: marca el registro recién creado como `synced`. */
async function markSynced(db: Database) {
  await synchronize({
    database: db,
    pullChanges: async () => ({ changes: emptyEvents, timestamp: 6000 }) as never,
    pushChanges: async () => {},
  });
}

describe('HITO 85: conflictos de pull visibles', () => {
  test('un cambio local y otro remoto se reporta como conflicto y la edición local gana', async () => {
    const db = makeDb();
    const event = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda local', eventDate: new Date(1000) },
      'u1',
    );
    await markSynced(db);
    // Edición local pendiente (sin subir): sólo `name`.
    await db.write(async () => event.update((e) => (e.name = 'Boda editada local')));

    const collector = createConflictCollector();
    let pushed: any = null;
    await synchronize({
      database: db,
      pullChanges: async () =>
        ({
          changes: { events: { created: [], updated: [remoteEvent(event.id)], deleted: [] } },
          timestamp: 9000,
        }) as never,
      pushChanges: async ({ changes }) => {
        pushed = changes;
      },
      conflictResolver: (table, local, _remote, resolved) => {
        collector.resolve(String(table), local);
        return resolved;
      },
    });

    const summary = collector.summary();
    expect(summary.total).toBe(1);
    expect(summary.byTable).toEqual({ events: 1 });
    expect(summary.items[0].table).toBe('events');
    expect(summary.items[0].columns).toContain('name');

    const after = await db.get<EventModel>('events').find(event.id);
    // La columna editada localmente gana…
    expect(after.name).toBe('Boda editada local');
    // …y las que el usuario no tocó se toman de la versión remota (fusión).
    expect(after.venue).toBe('Salón remoto');
    expect(after.guestCount).toBe(5);
    // El cambio local sigue viajando al remoto (no se pierde).
    expect((pushed?.events?.updated ?? []).map((r: { id: string }) => r.id)).toContain(event.id);
  });

  test('una actualización remota sin cambios locales pendientes no es conflicto', async () => {
    const db = makeDb();
    const event = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) },
      'u1',
    );
    await markSynced(db);

    const collector = createConflictCollector();
    await synchronize({
      database: db,
      pullChanges: async () =>
        ({
          changes: { events: { created: [], updated: [remoteEvent(event.id)], deleted: [] } },
          timestamp: 9000,
        }) as never,
      pushChanges: async () => {},
      conflictResolver: (table, local, _remote, resolved) => {
        collector.resolve(String(table), local);
        return resolved;
      },
    });

    expect(collector.summary().total).toBe(0);
    const after = await db.get<EventModel>('events').find(event.id);
    expect(after.name).toBe('Boda remota');
    expect(after.venue).toBe('Salón remoto');
  });
});
