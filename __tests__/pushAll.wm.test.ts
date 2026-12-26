import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { synchronize } from '@nozbe/watermelondb/sync';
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
import { SYNC_TABLES, type RawRow } from '../src/sync/mapping';
import { pushAllChanges, type ChangeSet, type PushAllClient } from '../src/sync/pushAll';
import * as repo from '../src/db/repository';

// HITO 42: prueba con WatermelonDB real (LokiJS) y un cliente falso que aplica
// las FK de Postgres. Demuestra que un alta offline de evento + hijos sube en
// un solo push, y que el orden importa (el control negativo reproduce el 23503
// que antes dejaba el sync en livelock).

const NOW = '2026-12-22T04:00:00.000Z';

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `wm-pushorder-${Math.random()}`,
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

const fkError = (table: string, column: string) => ({
  code: '23503',
  message: `insert or update on table "${table}" violates foreign key constraint on ${column}`,
});

/** Cliente que rechaza un hijo si su padre todavía no fue insertado. */
function fkEnforcingClient() {
  const seen = new Map<string, Set<string>>();
  const has = (table: string, id: unknown) =>
    id !== null && id !== undefined && Boolean(seen.get(table)?.has(String(id)));
  const mark = (table: string, id: unknown) => {
    if (!seen.has(table)) seen.set(table, new Set());
    seen.get(table)!.add(String(id));
  };
  const order: string[] = [];

  const client: PushAllClient = {
    upsert: async (table, rows) => {
      order.push(table);
      for (const row of rows) {
        if (table !== 'events' && !has('events', row.event_id)) {
          return { error: fkError(table, 'event_id') };
        }
        if (table === 'providers' && row.depends_on && !has('providers', row.depends_on)) {
          return { error: fkError(table, 'depends_on') };
        }
        if (table === 'timeline_nodes' && row.provider_id && !has('providers', row.provider_id)) {
          return { error: fkError(table, 'provider_id') };
        }
      }
      for (const row of rows) mark(table, row.id);
      return { error: null };
    },
    softDelete: async () => ({ error: null }),
  };

  return { client, seen, order };
}

function emptyRemoteChanges() {
  const changes: Record<string, ChangeSet> = {};
  for (const table of SYNC_TABLES) changes[table] = { created: [], updated: [], deleted: [] };
  return changes;
}

async function seedOfflineGraph(db: Database) {
  const event = await repo.createEvent(
    db,
    { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) },
    'u1',
  );
  const provider = await repo.createProvider(
    db,
    { eventId: event.id, name: 'Foto Luz', category: 'Fotografía' },
    'u1',
  );
  const guest = await repo.createGuest(
    db,
    { eventId: event.id, fullName: 'Ana', phone: '+54911' },
    'u1',
  );
  const item = await repo.createBudgetItem(
    db,
    { eventId: event.id, concept: 'Salón', amount: 100 },
    'u1',
  );
  const node = await repo.createTimelineNode(
    db,
    {
      eventId: event.id,
      providerId: provider.id,
      title: 'Maquillaje',
      startsAt: 1000,
      endsAt: 2000,
    },
    'u1',
  );
  return { event, provider, guest, item, node };
}

describe('push con FK reales sobre WatermelonDB (HITO 42)', () => {
  test('un evento nuevo con todos sus hijos sube en un solo sync, padre → hijo', async () => {
    const db = makeDb();
    const { event, provider, guest, item, node } = await seedOfflineGraph(db);
    const { client, seen, order } = fkEnforcingClient();

    await synchronize({
      database: db,
      pullChanges: async () => ({ changes: emptyRemoteChanges() as never, timestamp: 1 }),
      pushChanges: async ({ changes }) => {
        await pushAllChanges(changes as unknown as Record<string, ChangeSet>, client, {
          now: NOW,
          writer: 'u1',
          userId: 'u1',
        });
      },
    });

    expect(order[0]).toBe('events');
    expect(order.indexOf('events')).toBeLessThan(order.indexOf('guests'));
    expect(order.indexOf('events')).toBeLessThan(order.indexOf('providers'));
    expect(order.indexOf('providers')).toBeLessThan(order.indexOf('timeline_nodes'));

    expect([...seen.get('events')!]).toEqual([event.id]);
    expect(seen.get('guests')!.has(guest.id)).toBe(true);
    expect(seen.get('providers')!.has(provider.id)).toBe(true);
    expect(seen.get('budget_items')!.has(item.id)).toBe(true);
    expect(seen.get('timeline_nodes')!.has(node.id)).toBe(true);

    // Tras un push exitoso, Watermelon marca los cambios como sincronizados.
    const second: string[] = [];
    await synchronize({
      database: db,
      pullChanges: async () => ({ changes: emptyRemoteChanges() as never, timestamp: 2 }),
      pushChanges: async ({ changes }) => {
        for (const [table, set] of Object.entries(changes) as Array<[string, ChangeSet]>) {
          const total =
            (set.created ?? []).length + (set.updated ?? []).length + (set.deleted ?? []).length;
          if (total > 0) second.push(table);
        }
      },
    });
    expect(second).toEqual([]);
  });

  test('control negativo: con el hijo primero la FK falla; pushAllChanges lo reordena', async () => {
    const childFirst: Record<string, ChangeSet> = {
      guests: { created: [{ id: 'g1', event_id: 'e1' }] },
      events: { created: [{ id: 'e1', owner_id: 'u1' }] },
    };

    // Iterar los cambios crudos (el orden de las colecciones) rompe la FK.
    const raw = fkEnforcingClient();
    let rawError: unknown = null;
    for (const [table, set] of Object.entries(childFirst) as Array<[string, ChangeSet]>) {
      const { error } = await raw.client.upsert(
        table as never,
        [...(set.created ?? []), ...(set.updated ?? [])] as RawRow[],
      );
      if (error) {
        rawError = error;
        break;
      }
    }
    expect(rawError).toMatchObject({ code: '23503' });

    // El push real ordena padre → hijo y el mismo conjunto entra completo.
    const ordered = fkEnforcingClient();
    await pushAllChanges(childFirst, ordered.client, { now: NOW, writer: 'u1', userId: 'u1' });
    expect(ordered.order).toEqual(['events', 'guests']);
    expect(ordered.seen.get('events')!.has('e1')).toBe(true);
    expect(ordered.seen.get('guests')!.has('g1')).toBe(true);
  });
});

describe('push de providers con depends_on sobre WatermelonDB (HITO 43)', () => {
  /** Cliente que aplica solo la FK `providers.depends_on` entre requests. */
  function dependsOnClient() {
    const seen = new Set<string>();
    const pushed: string[] = [];
    const client: PushAllClient = {
      upsert: async (table, rows) => {
        if (table === 'providers') {
          for (const row of rows) {
            const dep = row.depends_on;
            if (typeof dep === 'string' && !seen.has(dep)) {
              return { error: fkError('providers', 'depends_on') };
            }
          }
          for (const row of rows) {
            seen.add(String(row.id));
            pushed.push(String(row.id));
          }
        }
        return { error: null };
      },
      softDelete: async () => ({ error: null }),
    };
    return { client, seen, pushed };
  }

  async function seedDependentProviders(db: Database) {
    const event = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Congreso', eventDate: new Date(1000) },
      'u1',
    );
    const parent = await repo.createProvider(
      db,
      { eventId: event.id, name: 'Escenario', category: 'Montaje' },
      'u1',
    );
    const child = await repo.createProvider(
      db,
      { eventId: event.id, name: 'Sonido', category: 'Audio', dependsOn: parent.id },
      'u1',
    );
    return { event, parent, child };
  }

  test('control negativo y reordenado: el hijo primero falla, pushAllChanges sube padre antes', async () => {
    const db = makeDb();
    const { parent, child } = await seedDependentProviders(db);

    // Con batchSize 1, el hijo creado primero falla si se empuja sin ordenar.
    const raw = dependsOnClient();
    const { error } = await raw.client.upsert('providers', [child._raw as unknown as RawRow]);
    expect(error).toMatchObject({ code: '23503' });

    const ordered = dependsOnClient();
    await pushAllChanges(
      { providers: { created: [child._raw, parent._raw] as unknown as RawRow[] } },
      ordered.client,
      { now: NOW, writer: 'u1', userId: 'u1', batchSize: 1 },
    );
    expect(ordered.pushed).toEqual([parent.id, child.id]);
    expect(ordered.seen.has(parent.id) && ordered.seen.has(child.id)).toBe(true);
  });

  test('un sync real de WatermelonDB sube evento y ambos proveedores con depends_on', async () => {
    const db = makeDb();
    const { event, parent, child } = await seedDependentProviders(db);
    const { client, seen } = dependsOnClient();

    await synchronize({
      database: db,
      pullChanges: async () => ({ changes: emptyRemoteChanges() as never, timestamp: 1 }),
      pushChanges: async ({ changes }) => {
        await pushAllChanges(changes as unknown as Record<string, ChangeSet>, client, {
          now: NOW,
          writer: 'u1',
          userId: 'u1',
          batchSize: 1,
        });
      },
    });

    expect(seen.has(parent.id)).toBe(true);
    expect(seen.has(child.id)).toBe(true);
    expect(seen.has(event.id)).toBe(false); // el cliente solo rastrea providers
  });

  test('rotar el invite_slug offline empuja el slug nuevo y nunca el viejo', async () => {
    const db = makeDb();
    const event = await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) },
      'u1',
    );
    const guest = await repo.createGuest(
      db,
      { eventId: event.id, fullName: 'Ana', inviteSlug: 'slug-viejo-push' },
      'u1',
    );
    const pushedGuests: RawRow[] = [];
    const client: PushAllClient = {
      upsert: async (table, rows) => {
        if (table === 'guests') pushedGuests.push(...rows);
        return { error: null };
      },
      softDelete: async () => ({ error: null }),
    };
    const push = async (timestamp: number) => {
      await synchronize({
        database: db,
        pullChanges: async () => ({ changes: emptyRemoteChanges() as never, timestamp }),
        pushChanges: async ({ changes }) => {
          await pushAllChanges(changes as unknown as Record<string, ChangeSet>, client, {
            now: NOW,
            writer: 'u1',
            userId: 'u1',
          });
        },
      });
    };

    await push(1);
    expect(pushedGuests.map((r) => r.invite_slug)).toEqual(['slug-viejo-push']);

    await repo.rotateGuestInviteSlug(db, guest.id, 'u1', () => 'slug-nuevo-push');
    pushedGuests.length = 0;
    await push(2);

    // `localToRemote` abre la columna cifrada: al backend viaja el slug nuevo.
    expect(pushedGuests.map((r) => r.invite_slug)).toEqual(['slug-nuevo-push']);
    expect(pushedGuests.some((r) => r.invite_slug === 'slug-viejo-push')).toBe(false);
    expect((await db.get<GuestModel>('guests').find(guest.id)).inviteSlug).toBe('slug-nuevo-push');
  });
});
