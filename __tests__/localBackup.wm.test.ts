import { Database } from '@nozbe/watermelondb';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { schema } from '../src/db/watermelonSchema';
import {
  AuditLogModel,
  BudgetItemModel,
  EventModel,
  GuestModel,
  ProviderModel,
  TimelineNodeModel,
} from '../src/db/models';
import { aadFor, createFieldCipher, resetFieldCrypto, setFieldCipher } from '../src/db/fieldCrypto';
import { createEvent } from '../src/db/repository';
import { acquireLocalMaintenance } from '../src/db/localMaintenance';
import {
  captureRawSnapshot,
  replaceDatabaseSnapshot,
  replaceTenantStorage,
  sealOfflineQueueSnapshots,
} from '../src/db/localBackup';
import { isSealedPayload } from '../src/sync/queueCrypto';

const KEY = new Uint8Array(32).fill(0x58);
const IV = (n: number) => new Uint8Array(n).fill(0x32);
const cipher = createFieldCipher(KEY, IV);
const rawSecret = (table: string, column: string, value: string) =>
  cipher.seal(value, aadFor(table, column));

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: 'local-backup-' + Math.random(),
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
    ],
  });
}

function eventRaw(id: string, ownerId: string) {
  return {
    id,
    _status: 'synced',
    _changed: '',
    owner_id: ownerId,
    name: 'Evento ' + id,
    event_date: 1766500000000,
    venue: rawSecret('events', 'venue', 'Salón Norte'),
    venue_lat: null,
    venue_lng: null,
    mode: 'zen',
    guest_count: 1,
    is_deleted: false,
    last_write_at: 1766500000000,
    last_writer: ownerId,
    created_at: 1766500000000,
    updated_at: 1766500000000,
  };
}

function guestRaw(id: string, eventId: string, status: 'created' | 'updated' | 'synced' | 'deleted') {
  return {
    id,
    _status: status,
    _changed: status === 'updated' ? 'rsvp_status' : status === 'deleted' ? 'is_deleted' : '',
    event_id: eventId,
    full_name: rawSecret('guests', 'full_name', 'Ana Pérez'),
    phone: rawSecret('guests', 'phone', '+54 11 5555 0000'),
    invite_slug: rawSecret('guests', 'invite_slug', 'slug-ana-123'),
    rsvp_status: 'confirmed',
    dietary: rawSecret('guests', 'dietary', 'sin gluten'),
    table_id: null,
    source: 'manual',
    is_deleted: status === 'deleted',
    last_write_at: 1766500000000,
    last_writer: 'owner-1',
    created_at: 1766500000000,
    updated_at: 1766500000000,
  };
}

function fakeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async getItem(key: string) { return values.get(key) ?? null; },
    async getAllKeys() { return [...values.keys()]; },
    async multiSet(entries: Array<[string, string]>) {
      for (const [key, value] of entries) values.set(key, value);
    },
    async multiRemove(keys: string[]) {
      for (const key of keys) values.delete(key);
    },
  };
}

describe('backup lógico SQLite + colas locales', () => {
  beforeEach(() => setFieldCipher(cipher));
  afterEach(() => resetFieldCrypto());

  test('captura y restaura filas crudas, cambios pendientes, tombstones y cursor', async () => {
    const source = makeDb();
    const target = makeDb();
    const ownerId = 'owner-1';

    await source.write(async () => {
      await source.batch(
        source.get('events').prepareCreateFromDirtyRaw(eventRaw('event-1', ownerId)),
        source.get('guests').prepareCreateFromDirtyRaw(guestRaw('guest-updated', 'event-1', 'updated')),
        source.get('guests').prepareCreateFromDirtyRaw(guestRaw('guest-deleted', 'event-1', 'deleted')),
      );
    });
    await source.adapter.setLocal('__watermelon_last_pulled_at', '1766500000000');
    await source.adapter.setLocal('__watermelon_last_pulled_schema_version', '5');

    await target.write(async () => {
      await target.batch(
        target.get('events').prepareCreateFromDirtyRaw(eventRaw('event-old', ownerId)),
      );
    });

    const storage = fakeStorage({
      '@eventops/retry-queue': JSON.stringify([{ id: 'retry-1', table: 'guests' }]),
      '@eventops/members-cache/event-1': JSON.stringify({ v: 1, members: [] }),
      '@eventops/members-cache/old-event': JSON.stringify({ v: 1, members: [] }),
      '@eventops/last-user-id': ownerId,
      '@eventops/auth/token': 'must-not-be-read-or-restored',
    });

    const snapshot = await captureRawSnapshot(source as never, storage as never);
    expect(snapshot.tables.guests[0]._status).toBe('updated');
    expect(snapshot.tables.guests[0]._changed).toBe('rsvp_status');
    expect(snapshot.deletedRecords.guests.map((r) => r.id)).toContain('guest-deleted');
    expect(snapshot.deletedRecords.guests[0]._status).toBe('deleted');
    expect(snapshot.syncMetadata.lastPulledAt).toBe('1766500000000');
    expect(snapshot.asyncStorage['@eventops/last-user-id']).toBeUndefined();
    expect(snapshot.asyncStorage['@eventops/auth/token']).toBeUndefined();
    expect(snapshot.asyncStorage['@eventops/members-cache/old-event']).toBeUndefined();

    await replaceDatabaseSnapshot(target as never, snapshot);
    await replaceTenantStorage(storage as never, snapshot.asyncStorage);

    const events = await target.get<EventModel>('events').query().fetch();
    const guests = await target.get<GuestModel>('guests').query().fetch();
    const deletedGuestIds = await target.adapter.getDeletedRecords('guests');

    expect(events.map((row) => row.id)).toEqual(['event-1']);
    expect(guests.map((row) => row.id)).toEqual(['guest-updated']);
    expect(guests[0].fullName).toBe('Ana Pérez');
    expect(guests[0].phone).toBe('+54 11 5555 0000');
    expect((guests[0] as unknown as { _raw: { _status: string; _changed: string } })._raw._status).toBe('updated');
    expect((guests[0] as unknown as { _raw: { _status: string; _changed: string } })._raw._changed).toBe('rsvp_status');
    expect(deletedGuestIds).toContain('guest-deleted');
    expect(await target.adapter.getLocal('__watermelon_last_pulled_at')).toBe('1766500000000');
    expect(storage.values.get('@eventops/retry-queue')).toBe(snapshot.asyncStorage['@eventops/retry-queue']);
    expect(storage.values.has('@eventops/members-cache/event-1')).toBe(true);
    expect(storage.values.get('@eventops/last-user-id')).toBe(ownerId);
    expect(storage.values.has('@eventops/auth/token')).toBe(true);
  });

  test('bloquea escrituras normales de WatermelonDB mientras el backup posee exclusividad', async () => {
    const db = makeDb();
    const release = await acquireLocalMaintenance();
    let finished = false;
    const write = createEvent(db, {
      ownerId: 'owner-1',
      name: 'Evento durante backup',
      eventDate: new Date('2026-12-23T12:00:00.000Z'),
    }).then(() => { finished = true; });

    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(finished).toBe(false);
      expect(await db.get<EventModel>('events').query().fetch()).toHaveLength(0);
    } finally {
      release();
    }

    await write;
    const events = await db.get<EventModel>('events').query().fetch();
    expect(finished).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0].name).toBe('Evento durante backup');
  });

  test('una sustitución del storage elimina cachés no presentes en el backup y conserva las claves de auth', async () => {
    const storage = fakeStorage({
      '@eventops/members-cache/old-event': 'old-cache',
      '@eventops/pending-invite': 'old-invite',
      '@eventops/last-user-id': 'owner-1',
      '@eventops/auth/token': 'session-token',
    });
    await replaceTenantStorage(storage as never, {
      '@eventops/members-cache/new-event': 'new-cache',
    });
    expect(storage.values.has('@eventops/members-cache/old-event')).toBe(false);
    expect(storage.values.get('@eventops/members-cache/new-event')).toBe('new-cache');
    expect(storage.values.has('@eventops/pending-invite')).toBe(false);
    expect(storage.values.get('@eventops/last-user-id')).toBe('owner-1');
    expect(storage.values.get('@eventops/auth/token')).toBe('session-token');
  });
});


describe('normalización cifrada de colas durante backup', () => {
  beforeEach(() => setFieldCipher(cipher));
  afterEach(() => resetFieldCrypto());
  test('normaliza colas legacy en claro a AES-GCM y mantiene sobres ya sellados', () => {
    const sealForTable = (table: string, payload: unknown) => {
      if (isSealedPayload(payload)) return payload;
      return {
        __eventops_sealed: cipher.seal(JSON.stringify(payload), aadFor(table, 'payload')),
      };
    };
    const existingSealed = sealForTable('guests', { full_name: 'Ya cifrado' });
    const queues: Record<string, string> = {
      '@eventops/retry-queue': JSON.stringify([
        {
          id: 'retry-1', table: 'guests', op: 'upsert', attempts: 0,
          nextRetryAt: 1766500000000, payload: { full_name: 'Ana Pérez' },
        },
        {
          id: 'retry-2', table: 'guests', op: 'upsert', attempts: 1,
          nextRetryAt: 1766500001000, payload: existingSealed,
        },
      ]),
      '@eventops/retry-dead-letter': JSON.stringify([]),
      '@eventops/members-outbox': JSON.stringify({ v: 1, ops: [{ eventId: 'event-1', role: 'staff' }] }),
      '@eventops/members-outbox-dead': JSON.stringify({ v: 1, ops: [] }),
    };

    sealOfflineQueueSnapshots(queues, sealForTable);

    const retry = JSON.parse(queues['@eventops/retry-queue']);
    expect(isSealedPayload(retry[0].payload)).toBe(true);
    expect(cipher.open(retry[0].payload.__eventops_sealed, aadFor('guests', 'payload')))
      .toBe(JSON.stringify({ full_name: 'Ana Pérez' }));
    expect(retry[1].payload).toEqual(existingSealed);

    const outbox = JSON.parse(queues['@eventops/members-outbox']);
    expect(isSealedPayload(outbox)).toBe(true);
    expect(cipher.open(outbox.__eventops_sealed, aadFor('event_members', 'payload')))
      .toBe(JSON.stringify({ v: 1, ops: [{ eventId: 'event-1', role: 'staff' }] }));
    expect(JSON.parse(queues['@eventops/retry-dead-letter'])).toEqual([]);
  });

  test('rechaza operaciones de retry incompletas antes de escribir un backup', () => {
    const queues = {
      '@eventops/retry-queue': JSON.stringify([
        { id: 'retry-1', table: 'guests', payload: { full_name: 'Ana Pérez' } },
      ]),
    };
    expect(() => sealOfflineQueueSnapshots(queues, (table, payload) => ({
      __eventops_sealed: cipher.seal(JSON.stringify(payload), aadFor(table, 'payload')),
    }))).toThrow(/registro incompleto/);
  });

  test('rechaza una cola offline dañada antes de escribir un backup o reemplazar el dispositivo', () => {
    const queues = {
      '@eventops/retry-queue': '{"truncated":',
    };
    expect(() => sealOfflineQueueSnapshots(queues, (table, payload) => ({
      __eventops_sealed: cipher.seal(JSON.stringify(payload), aadFor(table, 'payload')),
    }))).toThrow(/JSON dañado/);
  });

});
