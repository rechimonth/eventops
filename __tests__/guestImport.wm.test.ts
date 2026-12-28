import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { firstValueFrom } from 'rxjs';
import { filter } from 'rxjs/operators';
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
import { isValidInviteSlug } from '../src/lib/inviteSlug';

// HITO 92: la importación masiva escribe contra WatermelonDB real (LokiJS), no
// contra un mock: se verifica el mismo camino que usa la UI y las filas sucias
// que el sync empujará. El cifrado en reposo se prueba en fieldEncryption.wm.

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `import-${Math.random()}`,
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

async function seedEvent(db: Database): Promise<string> {
  const event = await repo.createEvent(
    db,
    { ownerId: 'user-a', name: 'Boda', eventDate: new Date('2026-03-14T20:00:00Z') },
    'user-a',
  );
  return event.id;
}

test('importa varias filas en un solo batch con cifrado y campos de sync', async () => {
  const db = makeDb();
  const eventId = await seedEvent(db);

  const count = await repo.importGuests(
    db,
    eventId,
    [
      { fullName: 'Ana Pérez', phone: '+54 9 11 5555-1234', dietary: 'vegetariana', tableId: 'M1' },
      { fullName: 'Luis Gómez' },
    ],
    'user-a',
  );

  expect(count).toBe(2);
  const guests = await db.get<GuestModel>('guests').query().fetch();
  expect(guests).toHaveLength(2);

  const ana = guests.find((g) => g.fullName === 'Ana Pérez')!;
  expect(ana.phone).toBe('+54 9 11 5555-1234');
  expect(ana.dietary).toBe('vegetariana');
  expect(ana.tableId).toBe('M1');
  expect(ana.eventId).toBe(eventId);
  expect(ana.rsvp).toBe('pending');
  expect(ana.source).toBe('manual');
  expect(ana.isDeleted).toBe(false);
  expect(ana.lastWriter).toBe('user-a');
  expect(ana.lastWriteAt).toBeGreaterThan(0);
  expect(ana.id).toMatch(UUID_V4);
  expect(isValidInviteSlug(ana.inviteSlug ?? '')).toBe(true);

  const luis = guests.find((g) => g.fullName === 'Luis Gómez')!;
  expect(luis.phone ?? '').toBe('');
  expect(luis.inviteSlug).not.toBe(ana.inviteSlug);
});

test('las filas importadas quedan sucias para que el sync las empuje', async () => {
  const db = makeDb();
  const eventId = await seedEvent(db);
  await repo.importGuests(db, eventId, [{ fullName: 'Ana' }, { fullName: 'Luis' }], 'user-a');

  const guests = await db.get<GuestModel>('guests').query().fetch();
  expect(guests.every((g) => g._raw._status === 'created')).toBe(true);
});

test('la lista observable del evento ve los invitados importados', async () => {
  const db = makeDb();
  const eventId = await seedEvent(db);
  await repo.importGuests(db, eventId, [{ fullName: 'Ana' }, { fullName: 'Luis' }]);

  const rows = await firstValueFrom(
    repo.observeGuests(db, eventId).pipe(filter((list) => list.length === 2)),
  );
  expect(rows.map((g) => g.fullName).sort()).toEqual(['Ana', 'Luis']);
});

test('sin filas o sin evento no escribe nada', async () => {
  const db = makeDb();
  const eventId = await seedEvent(db);

  await expect(repo.importGuests(db, eventId, [])).rejects.toThrow(/No hay invitados/);
  await expect(repo.importGuests(db, '  ', [{ fullName: 'Ana' }])).rejects.toThrow(/Elegí un evento/);
  await expect(repo.importGuests(db, eventId, [{ fullName: '   ' }])).rejects.toThrow(/necesita un nombre/);

  const guests = await db.get<GuestModel>('guests').query().fetch();
  expect(guests).toHaveLength(0);
});

// HITO 93: el repositorio vuelve a mirar la base antes de escribir, así que
// reimportar la misma lista no duplica aunque el panel tenga estado viejo.

test('reimportar la misma lista no crea filas nuevas', async () => {
  const db = makeDb();
  const eventId = await seedEvent(db);
  const rows = [
    { fullName: 'Ana Pérez', phone: '+54 9 11 5555-1234' },
    { fullName: 'Luis Gómez' },
  ];

  expect(await repo.importGuests(db, eventId, rows, 'user-a')).toBe(2);
  expect(await repo.importGuests(db, eventId, rows, 'user-a')).toBe(0);

  const guests = await db.get<GuestModel>('guests').query().fetch();
  expect(guests).toHaveLength(2);
});

test('sólo se crean los que faltaban', async () => {
  const db = makeDb();
  const eventId = await seedEvent(db);
  await repo.importGuests(db, eventId, [{ fullName: 'Ana' }], 'user-a');

  const count = await repo.importGuests(
    db,
    eventId,
    [{ fullName: 'Ana' }, { fullName: 'Luis' }],
    'user-a',
  );

  expect(count).toBe(1);
  const names = (await db.get<GuestModel>('guests').query().fetch()).map((g) => g.fullName).sort();
  expect(names).toEqual(['Ana', 'Luis']);
});

test('un homónimo con otro teléfono sí se importa', async () => {
  const db = makeDb();
  const eventId = await seedEvent(db);
  await repo.importGuests(db, eventId, [{ fullName: 'Juan Pérez', phone: '1155551111' }]);

  const count = await repo.importGuests(db, eventId, [
    { fullName: 'Juan Pérez', phone: '1155552222' },
  ]);

  expect(count).toBe(1);
  expect(await db.get<GuestModel>('guests').query().fetch()).toHaveLength(2);
});
