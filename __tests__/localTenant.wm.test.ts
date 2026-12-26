import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
import { schema } from '../src/db/watermelonSchema';
import {
  AuditLogModel,
  PaymentModel,
  BudgetItemModel,
  EventModel,
  GuestModel,
  ProviderModel,
  TimelineNodeModel,
} from '../src/db/models';
import * as repo from '../src/db/repository';
import {
  LAST_USER_KEY,
  applyTenantTransition,
  type TenantTransitionDeps,
} from '../src/db/localTenant';
import { RETRY_QUEUE_KEY } from '../src/sync/RetryQueue';

// HITO 44 (integración con WatermelonDB real): el cambio de usuario borra de
// verdad las filas locales, y el mismo usuario las conserva.

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `tenant-${Math.random()}`,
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

function depsFor(db: Database, store: Map<string, string>): TenantTransitionDeps {
  return {
    readLastUser: async () => store.get(LAST_USER_KEY) ?? null,
    writeLastUser: async (id) => {
      store.set(LAST_USER_KEY, id);
    },
    removeItem: async (key) => {
      store.delete(key);
    },
    allKeys: async () => [...store.keys()],
    resetDatabase: async () => {
      await db.write(async () => {
        await db.unsafeResetDatabase();
      });
    },
  };
}

async function seedEventAndGuest(db: Database, ownerId: string) {
  const event = await repo.createEvent(db, {
    ownerId,
    name: 'Boda de prueba',
    eventDate: new Date(1_700_000_000_000),
  });
  await repo.createGuest(db, { eventId: event.id, fullName: 'Invitado Uno' });
  return event;
}

describe('aislamiento local (WatermelonDB real)', () => {
  test('un usuario distinto vacía la base local', async () => {
    const db = makeDb();
    const store = new Map<string, string>([
      [LAST_USER_KEY, A],
      [RETRY_QUEUE_KEY, '[]'],
    ]);
    await seedEventAndGuest(db, A);
    expect(await db.get('events').query().fetchCount()).toBe(1);
    expect(await db.get('guests').query().fetchCount()).toBe(1);

    await expect(applyTenantTransition(B, depsFor(db, store))).resolves.toBe('wipe');

    expect(await db.get('events').query().fetchCount()).toBe(0);
    expect(await db.get('guests').query().fetchCount()).toBe(0);
    expect(store.get(LAST_USER_KEY)).toBe(B);
    expect(store.has(RETRY_QUEUE_KEY)).toBe(false);
  });

  test('el mismo usuario conserva la base local', async () => {
    const db = makeDb();
    const store = new Map<string, string>([[LAST_USER_KEY, A]]);
    await seedEventAndGuest(db, A);

    await expect(applyTenantTransition(A, depsFor(db, store))).resolves.toBe('keep');

    expect(await db.get('events').query().fetchCount()).toBe(1);
    expect(await db.get('guests').query().fetchCount()).toBe(1);
  });

  test('cerrar sesión no borra y el siguiente usuario distinto sí', async () => {
    const db = makeDb();
    const store = new Map<string, string>([[LAST_USER_KEY, A]]);
    await seedEventAndGuest(db, A);

    await expect(applyTenantTransition(null, depsFor(db, store))).resolves.toBe('keep');
    expect(await db.get('events').query().fetchCount()).toBe(1);

    await expect(applyTenantTransition(B, depsFor(db, store))).resolves.toBe('wipe');
    expect(await db.get('events').query().fetchCount()).toBe(0);
  });
});
