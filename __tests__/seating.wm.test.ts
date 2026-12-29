import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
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
import * as repo from '../src/db/repository';

// HITO 94: el acomodo del salón se verifica contra WatermelonDB real (LokiJS),
// no contra un mock: mismos caminos que usa el panel y filas sucias para el push.

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `seating-${Math.random()}`,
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

async function seed(db: Database, names: string[], tableId?: string) {
  const event = await repo.createEvent(
    db,
    { ownerId: 'user-a', name: 'Boda', eventDate: new Date('2026-03-14T20:00:00Z') },
    'user-a',
  );
  const guests = [];
  for (const fullName of names) {
    guests.push(await repo.createGuest(db, { eventId: event.id, fullName, tableId }, 'user-a'));
  }
  return { eventId: event.id, guests };
}

test('unassignGuestTable saca de la mesa sin tocar el resto del invitado', async () => {
  const db = makeDb();
  const { guests } = await seed(db, ['Ana'], 'M1');
  const before = Date.now();

  const updated = await repo.unassignGuestTable(db, guests[0].id, 'user-b');

  expect(updated.tableId).toBeNull();
  expect(updated.fullName).toBe('Ana');
  expect(updated.lastWriter).toBe('user-b');
  expect(updated.lastWriteAt).toBeGreaterThanOrEqual(before);
});

test('unassignGuestTable es idempotente si ya estaba sin mesa', async () => {
  const db = makeDb();
  const { guests } = await seed(db, ['Ana']);

  const first = await repo.unassignGuestTable(db, guests[0].id);
  const second = await repo.unassignGuestTable(db, guests[0].id);

  expect(first.tableId).toBeNull();
  expect(second.tableId).toBeNull();
});

test('assignGuestTables acomoda varios invitados en un solo batch', async () => {
  const db = makeDb();
  const { guests } = await seed(db, ['Ana', 'Beto', 'Caro']);

  const count = await repo.assignGuestTables(
    db,
    [
      { guestId: guests[0].id, tableId: 'M1' },
      { guestId: guests[1].id, tableId: ' M2 ' },
      { guestId: guests[2].id, tableId: 'M2' },
    ],
    'user-a',
  );

  expect(count).toBe(3);
  const stored = await db.get<GuestModel>('guests').query().fetch();
  const byName = new Map(stored.map((g) => [g.fullName, g]));
  expect(byName.get('Ana')?.tableId).toBe('M1');
  expect(byName.get('Beto')?.tableId).toBe('M2');
  expect(byName.get('Caro')?.tableId).toBe('M2');
  expect(stored.every((g) => g.lastWriter === 'user-a')).toBe(true);
});

test('assignGuestTables deja ganar la última mesa para un invitado repetido', async () => {
  const db = makeDb();
  const { guests } = await seed(db, ['Ana']);

  await repo.assignGuestTables(db, [
    { guestId: guests[0].id, tableId: 'M1' },
    { guestId: guests[0].id, tableId: 'M3' },
  ]);

  const stored = await db.get<GuestModel>('guests').find(guests[0].id);
  expect(stored.tableId).toBe('M3');
});

test('assignGuestTables con lista vacía no escribe nada', async () => {
  const db = makeDb();
  await seed(db, ['Ana']);
  await expect(repo.assignGuestTables(db, [])).resolves.toBe(0);
});

test('assignGuestTables rechaza una mesa vacía antes de escribir', async () => {
  const db = makeDb();
  const { guests } = await seed(db, ['Ana']);
  await expect(
    repo.assignGuestTables(db, [{ guestId: guests[0].id, tableId: '   ' }]),
  ).rejects.toThrow(/mesa/i);
  const stored = await db.get<GuestModel>('guests').find(guests[0].id);
  expect(stored.tableId ?? null).toBeNull();
});

test('assignGuestTables no deja el salón a medio acomodar si un id no existe', async () => {
  const db = makeDb();
  const { guests } = await seed(db, ['Ana', 'Beto']);

  await expect(
    repo.assignGuestTables(db, [
      { guestId: guests[0].id, tableId: 'M1' },
      { guestId: '00000000-0000-4000-8000-000000000000', tableId: 'M1' },
    ]),
  ).rejects.toBeTruthy();

  const stored = await db.get<GuestModel>('guests').find(guests[0].id);
  expect(stored.tableId ?? null).toBeNull();
});
