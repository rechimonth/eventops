import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { firstValueFrom } from 'rxjs';
import { filter } from 'rxjs/operators';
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
import { PROVIDER_FLOW } from '../src/logistics/dispatch';

// Integración con WatermelonDB real (LokiJS). El repositorio recibe `Database`
// por parámetro, así que se prueba el mismo código que usa la UI en producción.
// Corre con --forceExit (LokiJS deja un temporizador vivo), igual que syncEngine.wm.

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `repo-${Math.random()}`,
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

function firstEmission<T>(observable: any, accept: (rows: T[]) => boolean): Promise<T[]> {
  return firstValueFrom(observable.pipe(filter(accept)));
}

async function seedProvider(db: Database, eventId: string, name = 'Foto Luz'): Promise<ProviderModel> {
  const providers = db.get<ProviderModel>('providers');
  return db.write(async () =>
    providers.create((p) => {
      p._raw.id = '11111111-1111-4111-8111-111111111111';
      p.eventId = eventId;
      p.category = 'Fotografía';
      p.name = name;
      p.status = PROVIDER_FLOW[0];
      p.durationMin = 60;
      p.qrToken = 'QR-1';
      p.isDeleted = false;
      p.lastWriteAt = 1;
    }),
  );
}

describe('repositorio live (WatermelonDB)', () => {
  test('createEvent genera UUID v4 válido y campos LWW', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    expect(ev.id).toMatch(UUID_V4);
    expect(ev.ownerId).toBe('u1');
    expect(ev.mode).toBe('zen');
    expect(ev.isDeleted).toBe(false);
    expect(ev.lastWriteAt).toBeGreaterThan(0);
  });

  test('updateEvent edita nombre, fecha y venue y registra el writer', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000), venue: 'Salón viejo', guestCount: 80 },
      'u1',
    );
    const newDate = new Date(2027, 4, 15, 12);

    const updated = await repo.updateEvent(
      db,
      ev.id,
      { name: '  Boda de Ana  ', eventDate: newDate, venue: '  Estancia La Paz  ' },
      'u2',
    );

    expect(updated.id).toBe(ev.id);
    expect(updated.name).toBe('Boda de Ana');
    expect(updated.eventDate.getTime()).toBe(newDate.getTime());
    expect(updated.venue).toBe('Estancia La Paz');
    // Campos que no forman parte de la edición quedan intactos.
    expect(updated.ownerId).toBe('u1');
    expect(updated.mode).toBe('zen');
    expect(updated.guestCount).toBe(80);
    expect(updated.lastWriter).toBe('u2');
    expect(updated.lastWriteAt).toBeGreaterThan(0);
  });

  test('updateEvent parcial no pisa nombre/fecha y limpia venue con null', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000), venue: 'Salón' },
      'u1',
    );

    const renamed = await repo.updateEvent(db, ev.id, { name: 'Boda 2027' }, 'u2');
    expect(renamed.name).toBe('Boda 2027');
    expect(renamed.eventDate.getTime()).toBe(1000);
    expect(renamed.venue).toBe('Salón');

    const cleared = await repo.updateEvent(db, ev.id, { venue: null }, 'u2');
    expect(cleared.name).toBe('Boda 2027');
    expect(cleared.eventDate.getTime()).toBe(1000);
    expect(cleared.venue).toBeNull();
  });

  test('createEvent guarda coordenadas del venue y updateEvent las edita y limpia', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(
      db,
      {
        ownerId: 'u1',
        name: 'Boda',
        eventDate: new Date(1000),
        venue: 'Estancia',
        venueLat: -34.9011,
        venueLng: -56.1645,
      },
      'u1',
    );
    expect(ev.venueLat).toBe(-34.9011);
    expect(ev.venueLng).toBe(-56.1645);

    const moved = await repo.updateEvent(db, ev.id, { venueLat: 40.4168, venueLng: -3.7038 }, 'u2');
    expect(moved.venueLat).toBe(40.4168);
    expect(moved.venueLng).toBe(-3.7038);
    expect(moved.venue).toBe('Estancia');
    expect(moved.lastWriter).toBe('u2');

    const cleared = await repo.updateEvent(db, ev.id, { venueLat: null, venueLng: null }, 'u3');
    expect(cleared.venueLat).toBeNull();
    expect(cleared.venueLng).toBeNull();
    expect(cleared.venue).toBe('Estancia');
  });

  test('updateEvent rechaza coordenadas fuera de rango o inválidas sin escribir', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000), venueLat: 10, venueLng: 20 },
      'u1',
    );

    await expect(
      repo.updateEvent(db, ev.id, { venueLat: 91, venueLng: 20 }, 'u2'),
    ).rejects.toThrow('Latitud fuera de rango');
    await expect(
      repo.updateEvent(db, ev.id, { venueLat: 10, venueLng: -181 }, 'u2'),
    ).rejects.toThrow('Longitud fuera de rango');
    await expect(
      repo.updateEvent(db, ev.id, { venueLat: Number.NaN, venueLng: 20 }, 'u2'),
    ).rejects.toThrow('Latitud inválida');
    await expect(
      repo.updateEvent(db, ev.id, { venueLat: 10, venueLng: Number.POSITIVE_INFINITY }, 'u2'),
    ).rejects.toThrow('Longitud inválida');

    const stored = await db.get<EventModel>('events').find(ev.id);
    expect(stored.venueLat).toBe(10);
    expect(stored.venueLng).toBe(20);
    expect(stored.lastWriter).toBe('u1');
    expect(stored.lastWriteAt).toBe(ev.lastWriteAt);
  });

  test('updateEvent exige un par completo y permite editar un solo eje si el otro ya existe', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) },
      'u1',
    );

    // Sin coordenadas previas, media coordenada es ambigua.
    await expect(repo.updateEvent(db, ev.id, { venueLat: 30 }, 'u2')).rejects.toThrow('juntas');
    await expect(repo.updateEvent(db, ev.id, { venueLng: 30 }, 'u2')).rejects.toThrow('juntas');

    // Limpiar lo que ya está vacío es no-op, no un error.
    const noop = await repo.updateEvent(db, ev.id, { venueLat: null }, 'u2');
    expect(noop.venueLat).toBeNull();
    expect(noop.venueLng).toBeNull();

    const paired = await repo.updateEvent(db, ev.id, { venueLat: 10, venueLng: 20 }, 'u2');
    expect(paired.venueLat).toBe(10);
    expect(paired.venueLng).toBe(20);

    // Con el par ya guardado, un solo eje se actualiza y el otro se conserva.
    const latOnly = await repo.updateEvent(db, ev.id, { venueLat: 11 }, 'u3');
    expect(latOnly.venueLat).toBe(11);
    expect(latOnly.venueLng).toBe(20);

    // Y limpiar exige limpiar ambos.
    await expect(repo.updateEvent(db, ev.id, { venueLat: null }, 'u3')).rejects.toThrow('juntas');
    const cleared = await repo.updateEvent(db, ev.id, { venueLat: null, venueLng: null }, 'u3');
    expect(cleared.venueLat).toBeNull();
    expect(cleared.venueLng).toBeNull();
  });

  test('updateEvent rechaza nombre vacío o fecha inválida sin escribir', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) }, 'u1');

    await expect(repo.updateEvent(db, ev.id, { name: '   ' }, 'u2')).rejects.toThrow('nombre');
    await expect(
      repo.updateEvent(db, ev.id, { eventDate: new Date(Number.NaN) }, 'u2'),
    ).rejects.toThrow('fecha');

    const stored = await db.get<EventModel>('events').find(ev.id);
    expect(stored.name).toBe('Boda');
    expect(stored.eventDate.getTime()).toBe(1000);
    expect(stored.lastWriter).toBe('u1');
    expect(stored.lastWriteAt).toBe(ev.lastWriteAt);
  });

  test('createGuest usa UUID, rsvp pending y se observa por evento', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana', phone: '+54911' });
    expect(guest.id).toMatch(UUID_V4);
    expect(guest.rsvp).toBe('pending');
    expect(guest.isDeleted).toBe(false);

    const rows = await firstEmission<GuestModel>(repo.observeGuests(db, ev.id), (r) => r.length === 1);
    expect(rows.map((g) => g.fullName)).toEqual(['Ana']);
  });

  test('observeGuests filtra por evento (no filtra datos de otro evento)', async () => {
    const db = makeDb();
    const ev1 = await repo.createEvent(db, { ownerId: 'u1', name: 'A', eventDate: new Date(1000) });
    const ev2 = await repo.createEvent(db, { ownerId: 'u1', name: 'B', eventDate: new Date(1000) });
    await repo.createGuest(db, { eventId: ev1.id, fullName: 'De A' });
    await repo.createGuest(db, { eventId: ev2.id, fullName: 'De B' });

    const rows = await firstEmission<GuestModel>(repo.observeGuests(db, ev1.id), (r) => r.length === 1);
    expect(rows.map((g) => g.fullName)).toEqual(['De A']);
  });

  test('assignGuestTable y confirmGuestRsvp actualizan el registro local', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' });
    const before = guest.lastWriteAt;

    const assigned = await repo.assignGuestTable(db, guest.id, 'M1');
    expect(assigned.tableId).toBe('M1');
    expect(assigned.lastWriteAt).toBeGreaterThanOrEqual(before);

    const confirmed = await repo.confirmGuestRsvp(db, guest.id);
    expect(confirmed.rsvp).toBe('confirmed');
  });

  test('advanceProvider recorre el flujo y se detiene en done', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    let provider = await seedProvider(db, ev.id);

    for (let i = 1; i < PROVIDER_FLOW.length; i++) {
      provider = await repo.advanceProvider(db, provider.id);
      expect(provider.status).toBe(PROVIDER_FLOW[i]);
    }
    const terminal = await repo.advanceProvider(db, provider.id);
    expect(terminal.status).toBe('done');
  });

  test('softDeleteRecord destruye un registro nunca sincronizado', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' });
    expect(guest._raw._status).toBe('created');

    await repo.softDeleteRecord(db, 'guests', guest.id);

    const remaining = await db.get<GuestModel>('guests').query().fetch();
    expect(remaining).toHaveLength(0);
  });

  test('createProvider genera UUID, qr_token único y defaults LWW', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });

    const a = await repo.createProvider(db, { eventId: ev.id, name: 'Foto Luz', category: 'Fotografía' }, 'u1');
    const b = await repo.createProvider(db, { eventId: ev.id, name: 'Sonido', category: 'Audio' }, 'u1');

    expect(a.id).toMatch(UUID_V4);
    expect(a.qrToken).toBeTruthy();
    expect(a.qrToken).not.toBe(b.qrToken);
    expect(a.status).toBe(PROVIDER_FLOW[0]);
    expect(a.durationMin).toBe(60);
    expect(a.isDeleted).toBe(false);
    expect(a.lastWriteAt).toBeGreaterThan(0);
    expect(a.lastWriter).toBe('u1');

    const rows = await firstEmission<ProviderModel>(
      repo.observeProviders(db, ev.id),
      (r) => r.length === 2,
    );
    expect(rows.map((p) => p.name).sort()).toEqual(['Foto Luz', 'Sonido']);
  });

  test('createProvider rechaza nombre o categoría vacíos', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });

    await expect(
      repo.createProvider(db, { eventId: ev.id, name: '   ', category: 'Audio' }),
    ).rejects.toThrow(/nombre/);
    await expect(
      repo.createProvider(db, { eventId: ev.id, name: 'DJ', category: '   ' }),
    ).rejects.toThrow(/categoría/);
  });

  test('createTimelineNode asigna sort_order incremental y se observa en ese orden', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const provider = await seedProvider(db, ev.id);

    const first = await repo.createTimelineNode(
      db,
      { eventId: ev.id, title: 'Montaje', startsAt: 5000, endsAt: 6000, providerId: provider.id },
      'u1',
    );
    const second = await repo.createTimelineNode(
      db,
      { eventId: ev.id, title: 'Ceremonia', startsAt: 1000, endsAt: 2000 },
      'u1',
    );

    expect(first.id).toMatch(UUID_V4);
    expect(first.sortOrder).toBe(0);
    expect(second.sortOrder).toBe(1);
    expect(first.providerId).toBe(provider.id);
    expect(first.lastWriter).toBe('u1');

    const rows = await firstEmission<TimelineNodeModel>(
      repo.observeTimeline(db, ev.id),
      (r) => r.length === 2,
    );
    // Orden por sort_order (inserción), no por hora de inicio.
    expect(rows.map((n) => n.title)).toEqual(['Montaje', 'Ceremonia']);
  });

  test('createTimelineNode rechaza rango inválido y título vacío', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });

    await expect(
      repo.createTimelineNode(db, { eventId: ev.id, title: 'X', startsAt: 2000, endsAt: 1000 }),
    ).rejects.toThrow(/fin/);
    await expect(
      repo.createTimelineNode(db, { eventId: ev.id, title: '   ', startsAt: 1, endsAt: 2 }),
    ).rejects.toThrow(/título/);
  });

  test('updateTimelineNode edita título y fin sin tocar el inicio, y registra writer', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const node = await repo.createTimelineNode(
      db,
      { eventId: ev.id, title: 'Montaje', startsAt: 5000, endsAt: 6000 },
      'u1',
    );

    const updated = await repo.updateTimelineNode(
      db,
      node.id,
      { title: '  Montaje general  ', endsAt: 9000 },
      'u2',
    );

    expect(updated.title).toBe('Montaje general');
    expect(updated.startsAt).toBe(5000); // no enviado: se conserva
    expect(updated.endsAt).toBe(9000);
    expect(updated.lastWriter).toBe('u2');
    expect(updated.lastWriteAt).toBeGreaterThanOrEqual(node.lastWriteAt);
  });

  test('updateTimelineNode rechaza título vacío y rango invertido sin escribir', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const node = await repo.createTimelineNode(
      db,
      { eventId: ev.id, title: 'Montaje', startsAt: 5000, endsAt: 6000 },
      'u1',
    );

    await expect(repo.updateTimelineNode(db, node.id, { title: '   ' })).rejects.toThrow(/título/);
    // mover el inicio más allá del fin existente debe fallar
    await expect(repo.updateTimelineNode(db, node.id, { startsAt: 8000 })).rejects.toThrow(/fin/);

    const fresh = await db.get<TimelineNodeModel>('timeline_nodes').find(node.id);
    expect(fresh.title).toBe('Montaje');
    expect(fresh.startsAt).toBe(5000);
    expect(fresh.endsAt).toBe(6000);
  });

  test('moveTimelineNode sube y baja la posición y es no-op en los extremos', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const a = await repo.createTimelineNode(db, { eventId: ev.id, title: 'A', startsAt: 1, endsAt: 2 }, 'u1');
    const b = await repo.createTimelineNode(db, { eventId: ev.id, title: 'B', startsAt: 1, endsAt: 2 }, 'u1');
    const c = await repo.createTimelineNode(db, { eventId: ev.id, title: 'C', startsAt: 1, endsAt: 2 }, 'u1');

    const titles = async () =>
      (
        await firstEmission<TimelineNodeModel>(repo.observeTimeline(db, ev.id), (r) => r.length === 3)
      ).map((n) => n.title);

    expect(await titles()).toEqual(['A', 'B', 'C']);

    await repo.moveTimelineNode(db, c.id, 'up', 'u2');
    expect(await titles()).toEqual(['A', 'C', 'B']);
    const movedC = await db.get<TimelineNodeModel>('timeline_nodes').find(c.id);
    expect(movedC.lastWriter).toBe('u2');

    // Ahora B quedó último: subirlo devuelve el orden original.
    await repo.moveTimelineNode(db, b.id, 'up', 'u2');
    expect(await titles()).toEqual(['A', 'B', 'C']);

    // Extremos: no reescriben (el sort_order del primero sigue en 0 y sin writer nuevo)
    const beforeFirst = await db.get<TimelineNodeModel>('timeline_nodes').find(a.id);
    await repo.moveTimelineNode(db, a.id, 'up', 'u3');
    await repo.moveTimelineNode(db, c.id, 'down', 'u3');
    expect(await titles()).toEqual(['A', 'B', 'C']);
    const afterFirst = await db.get<TimelineNodeModel>('timeline_nodes').find(a.id);
    expect(afterFirst.sortOrder).toBe(0);
    expect(afterFirst.lastWriteAt).toBe(beforeFirst.lastWriteAt);
  });

  test('moveTimelineNode normaliza sort_order duplicado en vez de perder el orden', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const a = await repo.createTimelineNode(
      db,
      { eventId: ev.id, title: 'A', startsAt: 1, endsAt: 2, sortOrder: 0 },
      'u1',
    );
    const b = await repo.createTimelineNode(
      db,
      { eventId: ev.id, title: 'B', startsAt: 1, endsAt: 2, sortOrder: 0 },
      'u1',
    );

    const before = await firstEmission<TimelineNodeModel>(
      repo.observeTimeline(db, ev.id),
      (r) => r.length === 2,
    );
    // Con sort_order empatado el orden previo lo decide el desempate estable:
    // se mueve el segundo visible, no un id concreto, para no depender del azar.
    const second = before[1];

    await repo.moveTimelineNode(db, second.id, 'up', 'u2');

    const rows = await firstEmission<TimelineNodeModel>(
      repo.observeTimeline(db, ev.id),
      (r) => r.length === 2,
    );
    expect(rows.map((n) => n.id)).toEqual([second.id, before[0].id]);
    expect(rows.map((n) => n.sortOrder)).toEqual([0, 1]);
    expect(a.id).not.toBe(b.id);
  });

  test('createGuest recorta el nombre y rechaza uno vacío', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });

    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: '  Ana Gómez  ' }, 'u1');
    expect(guest.fullName).toBe('Ana Gómez');
    expect(guest.lastWriter).toBe('u1');
    expect(guest.source).toBe('manual');

    await expect(repo.createGuest(db, { eventId: ev.id, fullName: '   ' })).rejects.toThrow(/nombre/);
  });

  test('createBudgetItem genera UUID, default de alícuota y campos LWW', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });

    const item = await repo.createBudgetItem(db, { eventId: ev.id, concept: 'Salón', amount: 500000 }, 'u1');
    expect(item.id).toMatch(UUID_V4);
    expect(item.concept).toBe('Salón');
    expect(item.amount).toBe(500000);
    expect(item.taxRate).toBeCloseTo(0.21);
    expect(item.isDeleted).toBe(false);
    expect(item.lastWriteAt).toBeGreaterThan(0);
    expect(item.lastWriter).toBe('u1');

    const custom = await repo.createBudgetItem(
      db,
      { eventId: ev.id, concept: 'Catering', amount: 900000, taxRate: 0.105 },
    );
    expect(custom.taxRate).toBeCloseTo(0.105);

    const rows = await firstEmission<BudgetItemModel>(
      repo.observeBudget(db, ev.id),
      (r) => r.length === 2,
    );
    expect(rows.map((b) => b.concept).sort()).toEqual(['Catering', 'Salón']);
  });

  test('createBudgetItem rechaza concepto vacío, monto negativo y alícuota inválida', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });

    await expect(
      repo.createBudgetItem(db, { eventId: ev.id, concept: '   ', amount: 10 }),
    ).rejects.toThrow(/concepto/);
    await expect(
      repo.createBudgetItem(db, { eventId: ev.id, concept: 'X', amount: -1 }),
    ).rejects.toThrow(/monto/i);
    await expect(
      repo.createBudgetItem(db, { eventId: ev.id, concept: 'X', amount: 10, taxRate: -0.1 }),
    ).rejects.toThrow(/alícuota/);
    await expect(
      repo.createBudgetItem(db, { eventId: ev.id, concept: 'X', amount: Number.NaN }),
    ).rejects.toThrow(/monto/i);
  });

  test('setBudgetItemAmount actualiza monto, LWW y rechaza negativos', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const item = await repo.createBudgetItem(db, { eventId: ev.id, concept: 'Salón', amount: 100 }, 'u1');
    const before = item.lastWriteAt;

    const updated = await repo.setBudgetItemAmount(db, item.id, 250, 'u2');
    expect(updated.amount).toBe(250);
    expect(updated.lastWriteAt).toBeGreaterThanOrEqual(before);
    expect(updated.lastWriter).toBe('u2');

    await expect(repo.setBudgetItemAmount(db, item.id, -5)).rejects.toThrow(/monto/i);

    const rows = await firstEmission<BudgetItemModel>(
      repo.observeBudget(db, ev.id),
      (r) => r.length === 1 && r[0].amount === 250,
    );
    expect(rows[0].amount).toBe(250);
  });

  test('updateGuest edita nombre y teléfono sin tocar mesa/RSVP y registra writer', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(
      db,
      { eventId: ev.id, fullName: 'Ana', phone: '+54911', tableId: 'M1' },
      'u1',
    );
    await repo.confirmGuestRsvp(db, guest.id, 'u1');

    const updated = await repo.updateGuest(
      db,
      guest.id,
      { fullName: '  Ana Gómez  ', phone: '+54922' },
      'u2',
    );

    expect(updated.fullName).toBe('Ana Gómez');
    expect(updated.phone).toBe('+54922');
    expect(updated.tableId).toBe('M1'); // no enviado: se conserva
    expect(updated.rsvp).toBe('confirmed');
    expect(updated.lastWriter).toBe('u2');
    expect(updated.lastWriteAt).toBeGreaterThanOrEqual(guest.lastWriteAt);
  });

  test('updateGuest limpia teléfono/dietaria con null y rechaza nombre vacío sin escribir', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(
      db,
      { eventId: ev.id, fullName: 'Ana', phone: '+54911', dietary: 'Vegana' },
    );

    const cleared = await repo.updateGuest(db, guest.id, { phone: null, dietary: null });
    expect(cleared.phone).toBeNull();
    expect(cleared.dietary).toBeNull();

    await expect(repo.updateGuest(db, guest.id, { fullName: '   ' })).rejects.toThrow(/nombre/);

    const fresh = await db.get<GuestModel>('guests').find(guest.id);
    expect(fresh.fullName).toBe('Ana');
  });

  test('updateProvider edita nombre, categoría y teléfono sin tocar estado/QR y registra writer', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const provider = await repo.createProvider(
      db,
      { eventId: ev.id, name: 'Foto Luz', category: 'Fotografía' },
      'u1',
    );

    const updated = await repo.updateProvider(
      db,
      provider.id,
      { name: '  Foto Norte  ', category: 'Foto', phone: '+54911' },
      'u2',
    );

    expect(updated.name).toBe('Foto Norte');
    expect(updated.category).toBe('Foto');
    expect(updated.phone).toBe('+54911');
    expect(updated.status).toBe(provider.status); // no enviado: se conserva
    expect(updated.qrToken).toBe(provider.qrToken);
    expect(updated.lastWriter).toBe('u2');
    expect(updated.lastWriteAt).toBeGreaterThanOrEqual(provider.lastWriteAt);
  });

  test('updateProvider rechaza nombre o categoría vacíos sin escribir', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const provider = await repo.createProvider(
      db,
      { eventId: ev.id, name: 'Foto Luz', category: 'Fotografía' },
    );

    await expect(repo.updateProvider(db, provider.id, { name: '   ' })).rejects.toThrow(/nombre/);
    await expect(repo.updateProvider(db, provider.id, { category: '' })).rejects.toThrow(/categoría/);

    const fresh = await db.get<ProviderModel>('providers').find(provider.id);
    expect(fresh.name).toBe('Foto Luz');
    expect(fresh.category).toBe('Fotografía');
  });

  test('updateBudgetItem edita concepto y alícuota sin tocar el monto y registra writer', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const item = await repo.createBudgetItem(
      db,
      { eventId: ev.id, concept: 'Salón', amount: 100 },
      'u1',
    );

    const updated = await repo.updateBudgetItem(
      db,
      item.id,
      { concept: '  Salón principal  ', taxRate: 0.105 },
      'u2',
    );

    expect(updated.concept).toBe('Salón principal');
    expect(updated.amount).toBe(100); // no enviado: se conserva
    expect(updated.taxRate).toBeCloseTo(0.105);
    expect(updated.lastWriter).toBe('u2');
    expect(updated.lastWriteAt).toBeGreaterThanOrEqual(item.lastWriteAt);
  });

  test('updateBudgetItem rechaza concepto vacío, monto y alícuota inválidos sin escribir', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const item = await repo.createBudgetItem(db, { eventId: ev.id, concept: 'Salón', amount: 100 });

    await expect(repo.updateBudgetItem(db, item.id, { concept: '   ' })).rejects.toThrow(/concepto/);
    await expect(repo.updateBudgetItem(db, item.id, { amount: -1 })).rejects.toThrow(/monto/i);
    await expect(repo.updateBudgetItem(db, item.id, { taxRate: -0.1 })).rejects.toThrow(/alícuota/);

    const fresh = await db.get<BudgetItemModel>('budget_items').find(item.id);
    expect(fresh.concept).toBe('Salón');
    expect(fresh.amount).toBe(100);
    expect(fresh.taxRate).toBeCloseTo(0.21);
  });

  test('assignGuestTable recorta la mesa, registra writer y rechaza mesa vacía', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' }, 'u1');

    const assigned = await repo.assignGuestTable(db, guest.id, '  Mesa 3  ', 'u2');
    expect(assigned.tableId).toBe('Mesa 3');
    expect(assigned.lastWriter).toBe('u2');
    expect(assigned.lastWriteAt).toBeGreaterThanOrEqual(guest.lastWriteAt);

    await expect(repo.assignGuestTable(db, guest.id, '   ')).rejects.toThrow(/mesa/i);

    const rows = await firstEmission<GuestModel>(
      repo.observeGuests(db, ev.id),
      (r) => r.length === 1 && r[0].tableId === 'Mesa 3',
    );
    expect(rows[0].lastWriter).toBe('u2');
  });

  test('confirmGuestRsvp registra writer y es idempotente', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' }, 'u1');
    expect(guest.rsvp).toBe('pending');

    const confirmed = await repo.confirmGuestRsvp(db, guest.id, 'u2');
    expect(confirmed.rsvp).toBe('confirmed');
    expect(confirmed.lastWriter).toBe('u2');
    const stamp = confirmed.lastWriteAt;

    // Segundo toque: no reescribe ni pierde el writer original.
    const again = await repo.confirmGuestRsvp(db, guest.id, 'u3');
    expect(again.rsvp).toBe('confirmed');
    expect(again.lastWriter).toBe('u2');
    expect(again.lastWriteAt).toBe(stamp);
  });

  test('advanceProvider registra writer en cada avance', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const provider = await repo.createProvider(db, { eventId: ev.id, name: 'Foto', category: 'Foto' }, 'u1');
    expect(provider.status).toBe(PROVIDER_FLOW[0]);

    const advanced = await repo.advanceProvider(db, provider.id, 'u2');
    expect(advanced.status).toBe(PROVIDER_FLOW[1]);
    expect(advanced.lastWriter).toBe('u2');
  });

  test('softDeleteRecord destruye un registro nunca sincronizado y es idempotente', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' }, 'u1');

    // _status === 'created': WatermelonDB no permite tombstone; se destruye.
    await repo.softDeleteRecord(db, 'guests', guest.id);
    expect(await db.get('guests').query().fetch()).toHaveLength(0);
    // Repetir el borrado (doble toque) no falla.
    await expect(repo.softDeleteRecord(db, 'guests', guest.id)).resolves.toBeUndefined();
  });

  test('createGuest genera un invite_slug aleatorio, único y no derivado del nombre', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const a = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' });
    const b = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana' });

    expect(a.inviteSlug).toMatch(/^[0-9a-f]{32}$/);
    expect(b.inviteSlug).toMatch(/^[0-9a-f]{32}$/);
    expect(a.inviteSlug).not.toBe(b.inviteSlug);
    // El alfabeto hex no contiene 'n': si el slug se derivara de "Ana",
    // aparecería; además debe ser más largo que cualquier slug por nombre.
    expect(a.inviteSlug).not.toContain('ana');
  });

  test('createGuest respeta un invite_slug explícito válido y rechaza uno inválido sin escribir', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, {
      eventId: ev.id,
      fullName: 'Ana',
      inviteSlug: 'slug-explicito-1',
    });
    expect(guest.inviteSlug).toBe('slug-explicito-1');

    await expect(
      repo.createGuest(db, { eventId: ev.id, fullName: 'Beto', inviteSlug: 'bad slug' }),
    ).rejects.toThrow(/invite_slug/);
    expect(await db.get('guests').query().fetch()).toHaveLength(1);
  });

  test('rotateGuestInviteSlug cambia la capability, sube el reloj LWW y registra el writer', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(
      db,
      { eventId: ev.id, fullName: 'Ana', phone: '+54911', inviteSlug: 'slug-viejo-1' },
      'u1',
    );
    await repo.assignGuestTable(db, guest.id, 'M1', 'u1');
    const before = await db.get<GuestModel>('guests').find(guest.id);

    const rotated = await repo.rotateGuestInviteSlug(
      db,
      guest.id,
      'u2',
      () => 'c'.repeat(32),
    );

    expect(rotated.id).toBe(guest.id);
    expect(rotated.inviteSlug).toBe('c'.repeat(32));
    expect(rotated.inviteSlug).not.toBe('slug-viejo-1');
    expect(rotated.lastWriteAt).toBeGreaterThanOrEqual(before.lastWriteAt);
    expect(rotated.lastWriter).toBe('u2');
    // Rotar sólo toca la capability: el resto del invitado sigue intacto.
    expect(rotated.fullName).toBe('Ana');
    expect(rotated.phone).toBe('+54911');
    expect(rotated.rsvp).toBe('pending');
    expect(rotated.tableId).toBe('M1');
    expect(await db.get('guests').query().fetch()).toHaveLength(1);
  });

  test('rotateGuestInviteSlug reintenta si el generador devuelve el slug actual', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana', inviteSlug: 'slug-viejo-2' });
    const values = ['slug-viejo-2', 'bad slug', 'd'.repeat(32)];

    const rotated = await repo.rotateGuestInviteSlug(db, guest.id, 'u1', () => values.shift() ?? 'e'.repeat(32));

    expect(rotated.inviteSlug).toBe('d'.repeat(32));
  });

  test('rotateGuestInviteSlug no escribe si no logra un slug distinto', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana', inviteSlug: 'slug-viejo-3' });
    const before = await db.get<GuestModel>('guests').find(guest.id);

    await expect(
      repo.rotateGuestInviteSlug(db, guest.id, 'u2', () => 'slug-viejo-3'),
    ).rejects.toThrow(/no se pudo generar/i);

    const after = await db.get<GuestModel>('guests').find(guest.id);
    expect(after.inviteSlug).toBe('slug-viejo-3');
    expect(after.lastWriteAt).toBe(before.lastWriteAt);
    expect(after.lastWriter).toBe(before.lastWriter);
  });

  test('rotateGuestInviteSlug rechaza un invitado borrado', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guest = await repo.createGuest(db, { eventId: ev.id, fullName: 'Ana', inviteSlug: 'slug-viejo-4' }, 'u1');
    // Tombstone de un registro ya sincronizado: `softDeleteRecord` destruiría
    // uno nunca sincronizado, que es otro camino.
    await db.write(async () => guest.update((g) => { g.isDeleted = true; }));

    await expect(
      repo.rotateGuestInviteSlug(db, guest.id, 'u2', () => 'f'.repeat(32)),
    ).rejects.toThrow(/borrado/);
  });

  test('rotateGuestInviteSlug no inventa una capability si el invitado no tiene slug válido', async () => {
    const db = makeDb();
    const ev = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) });
    const guests = db.get<GuestModel>('guests');
    const legacy = await db.write(async () =>
      guests.create((g) => {
        g._raw.id = '22222222-2222-4222-8222-222222222222';
        g.eventId = ev.id;
        g.fullName = 'Legacy';
        g.inviteSlug = 'bad slug';
        g.rsvp = 'pending';
        g.isDeleted = false;
        g.lastWriteAt = 1;
      }),
    );

    await expect(
      repo.rotateGuestInviteSlug(db, legacy.id, 'u2', () => 'g'.repeat(32)),
    ).rejects.toThrow(/enlace válido/i);

    const after = await db.get<GuestModel>('guests').find(legacy.id);
    expect(after.inviteSlug).toBe('bad slug');
    expect(after.lastWriteAt).toBe(1);
  });
});
