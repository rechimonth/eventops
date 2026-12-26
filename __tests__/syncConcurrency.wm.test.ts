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
import { SYNC_TABLES } from '../src/sync/mapping';
import { createSingleFlight } from '../src/sync/singleFlight';

// HITO 26: prueba con WatermelonDB real de que dos `synchronize()` concurrentes
// sobre la misma base se abortan mutuamente, y de que el single-flight lo evita.
// Corre en `npm run test:sync:wm` (LokiJS deja un temporizador vivo → --forceExit).

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `wm-concurrency-${Math.random()}`,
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

function emptyChanges(): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const table of SYNC_TABLES) {
    changes[table] = { created: [], updated: [], deleted: [] };
  }
  return changes;
}

function syncArgs(db: Database, counter: { pulls: number }) {
  return {
    database: db,
    pullChanges: async () => {
      counter.pulls += 1;
      // Latencia de red real: sin ella los dos syncs podrían no solaparse.
      await new Promise((r) => setTimeout(r, 5));
      return { changes: emptyChanges(), timestamp: Date.now() } as any;
    },
    pushChanges: async () => {},
  };
}

describe('sincronización concurrente con WatermelonDB real (HITO 26)', () => {
  test('control negativo: dos synchronize() a la vez abortan uno', async () => {
    const db = makeDb();
    const counter = { pulls: 0 };

    const results = await Promise.allSettled([
      synchronize(syncArgs(db, counter)),
      synchronize(syncArgs(db, counter)),
    ]);

    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toMatch(/Concurrent synchronization is not allowed/);
  });

  test('el single-flight ejecuta un solo sync y ambos llamadores resuelven', async () => {
    const db = makeDb();
    const counter = { pulls: 0 };
    const flight = createSingleFlight<void>();

    const results = await Promise.allSettled([
      flight.run(() => synchronize(syncArgs(db, counter))),
      flight.run(() => synchronize(syncArgs(db, counter))),
    ]);

    expect(counter.pulls).toBe(1);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(flight.isRunning()).toBe(false);
  });

  test('tras el ciclo compartido la base sigue sincronizando', async () => {
    const db = makeDb();
    const counter = { pulls: 0 };
    const flight = createSingleFlight<void>();

    await Promise.all([
      flight.run(() => synchronize(syncArgs(db, counter))),
      flight.run(() => synchronize(syncArgs(db, counter))),
    ]);
    await flight.run(() => synchronize(syncArgs(db, counter)));

    expect(counter.pulls).toBe(2);
  });
});
