import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { synchronize } from '@nozbe/watermelondb/sync';
import { schema, SYNC_TABLES } from '../src/db/watermelonSchema';
import {
  AuditLogModel,
  PaymentModel,
  BudgetItemModel,
  EventModel,
  GuestModel,
  ProviderModel,
  TimelineNodeModel,
} from '../src/db/models';
import { createFieldCipher, isSealed, resetFieldCrypto, setFieldCipher } from '../src/db/fieldCrypto';
import { localToRemote, remoteToLocal, splitRemoteRows, type RawRow } from '../src/sync/mapping';
import { buildTablePull, type PullLocalState } from '../src/sync/pullPlan';
import { toRemoteRows } from '../src/sync/pushBatch';
import { classifySyncError } from '../src/sync/syncErrors';
import { DB_SEALED_FLAG_KEY, sealExistingRows } from '../src/db/sealExisting';
import * as repo from '../src/db/repository';

// HITO 54: cifrado en reposo dentro de la base real (WatermelonDB/LokiJS).
//
// Lo que se verifica acá, con el repositorio y el `synchronize()` reales:
//   1. Al escribir, la PII queda SELLADA en la fila (una consulta al `_raw` no
//      encuentra el teléfono ni el nombre) y la UI lee texto plano.
//   2. El pull guarda sellado y el push manda texto plano: el servidor nunca
//      recibe un sobre.
//   3. Con otra llave se falla cerrado (la UI no ve cifrado, el push aborta con
//      causa `crypto`), nunca se sube basura.
//   4. Las columnas que se buscan por igualdad (`qr_token`) siguen en claro y
//      la búsqueda del check-in no se rompe.

const KEY = new Uint8Array(32).fill(0x31);
const EVENT = 'e0000000-0000-4000-8000-0000000000a1';
const TIMESTAMP = 9000;

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `enc-${Math.random()}`,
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

function installKey(fill = 0x31): void {
  setFieldCipher(
    createFieldCipher(new Uint8Array(32).fill(fill), (n) => new Uint8Array(n).fill(0x4d)),
  );
}

function localState(db: Database, table: (typeof SYNC_TABLES)[number]): PullLocalState {
  return {
    fetchLocalIds: () => db.get(table).query().fetchIds(),
    fetchDeletedIds: () => db.adapter.getDeletedRecords(table),
  };
}

async function runSync(db: Database, rowsByTable: Partial<Record<string, RawRow[]>> = {}) {
  const changes: Record<string, unknown> = {};
  for (const table of SYNC_TABLES) {
    changes[table] = await buildTablePull(table, rowsByTable[table] ?? [], localState(db, table));
  }
  let pushed: Record<string, { created?: RawRow[]; updated?: RawRow[]; deleted?: string[] }> | null =
    null;
  await synchronize({
    database: db,
    pullChanges: async () => ({ changes, timestamp: TIMESTAMP }) as never,
    pushChanges: async ({ changes: local }) => {
      pushed = local as never;
    },
  });
  return pushed as unknown as Record<
    string,
    { created?: RawRow[]; updated?: RawRow[]; deleted?: string[] }
  >;
}

/** `_raw` tipado como fila (el tipo del modelo no expone las columnas). */
const raw = (model: { _raw: unknown }): Record<string, unknown> =>
  model._raw as Record<string, unknown>;

const plainRow = (id: string, extra: RawRow = {}): RawRow => ({
  id,
  event_id: EVENT,
  full_name: 'Ana Pérez',
  phone: '+34 600 111 222',
  invite_slug: 'slug-ana-123',
  rsvp_status: 'pending',
  dietary: 'sin gluten',
  table_id: null,
  source: 'manual',
  is_deleted: false,
  last_write_at: 8000,
  created_at: 1000,
  updated_at: 8000,
  ...extra,
});

describe('cifrado en reposo de la base local (WatermelonDB)', () => {
  afterEach(() => resetFieldCrypto());

  test('al escribir, la PII queda sellada en la fila y la UI la lee en claro', async () => {
    installKey();
    const db = makeDb();
    await repo.createEvent(
      db,
      { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000), venue: 'Salón Ñandú' },
      'u1',
    );
    const guest = await repo.createGuest(
      db,
      { eventId: EVENT, fullName: 'Ana Pérez', phone: '+34 600 111 222', dietary: 'sin gluten' },
      'u1',
    );

    // Lo que está en disco (el `_raw` es lo que serializa el adaptador).
    expect(isSealed(raw(guest).phone)).toBe(true);
    expect(isSealed(raw(guest).full_name)).toBe(true);
    expect(isSealed(raw(guest).dietary)).toBe(true);
    expect(isSealed(raw(guest).invite_slug)).toBe(true);
    // Un volcado de la fila no contiene el teléfono ni el nombre.
    const dump = JSON.stringify(guest._raw);
    expect(dump).not.toContain('+34 600 111 222');
    expect(dump).not.toContain('Ana Pérez');
    expect(dump).not.toContain('sin gluten');

    // La UI no cambia: lee propiedades del modelo.
    expect(guest.fullName).toBe('Ana Pérez');
    expect(guest.phone).toBe('+34 600 111 222');
    expect(guest.dietary).toBe('sin gluten');
    expect(guest.inviteSlug).toMatch(/^[a-z0-9-]+$/i);

    const event = await db.get<EventModel>('events').find(
      (await db.get<EventModel>('events').query().fetch())[0].id,
    );
    expect(isSealed(raw(event).venue)).toBe(true);
    expect(event.venue).toBe('Salón Ñandú');

    // Un fetch posterior (otra instancia del modelo) también lee en claro.
    const fetched = await db.get<GuestModel>('guests').find(guest.id);
    expect(fetched.phone).toBe('+34 600 111 222');
  });

  test('el pull guarda sellado y la lectura sale en claro', async () => {
    installKey();
    const db = makeDb();
    await db.write(async () =>
      db.get<EventModel>('events').create((e) => {
        e._raw.id = EVENT;
        e.ownerId = 'u1';
        e.name = 'Boda';
        e.eventDate = new Date(1000);
        e.mode = 'zen';
        e.guestCount = 1;
        e.isDeleted = false;
        e.lastWriteAt = 1;
      }),
    );

    await runSync(db, { guests: [plainRow('g0000000-0000-4000-8000-000000000001')] });

    const guest = await db.get<GuestModel>('guests').find('g0000000-0000-4000-8000-000000000001');
    expect(isSealed(raw(guest).phone)).toBe(true);
    expect(isSealed(raw(guest).full_name)).toBe(true);
    expect(guest.phone).toBe('+34 600 111 222');
    expect(guest.fullName).toBe('Ana Pérez');
  });

  test('el push manda texto plano: el servidor nunca ve un sobre', async () => {
    installKey();
    const db = makeDb();
    await db.write(async () =>
      db.get<EventModel>('events').create((e) => {
        e._raw.id = EVENT;
        e.ownerId = 'u1';
        e.name = 'Boda';
        e.eventDate = new Date(1000);
        e.mode = 'zen';
        e.guestCount = 1;
        e.isDeleted = false;
        e.lastWriteAt = 1;
      }),
    );
    await repo.createGuest(
      db,
      { eventId: EVENT, fullName: 'Ana Pérez', phone: '+34 600 111 222', dietary: 'sin gluten' },
      'u1',
    );

    const pushed = await runSync(db, {});
    const raw = pushed.guests?.created ?? [];
    expect(raw).toHaveLength(1);
    // WatermelonDB entrega el `_raw` tal cual: sellado.
    expect(isSealed(raw[0].full_name)).toBe(true);

    // El camino real de push abre antes de hablar con Postgres.
    const remote = toRemoteRows('guests', raw, { now: new Date(TIMESTAMP).toISOString(), writer: 'u1' });
    expect(remote).toHaveLength(1);
    expect(remote[0].full_name).toBe('Ana Pérez');
    expect(remote[0].phone).toBe('+34 600 111 222');
    expect(remote[0].dietary).toBe('sin gluten');
    expect(JSON.stringify(remote)).not.toContain('enc1.');
  });

  test('con otra llave se falla cerrado: la UI no ve cifrado y el push aborta', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    installKey(0x31);
    const db = makeDb();
    await repo.createGuest(
      db,
      { eventId: EVENT, fullName: 'Ana Pérez', phone: '+34 600 111 222' },
      'u1',
    );

    installKey(0x99); // llave distinta (p. ej. Keystore restaurado de otro equipo)
    const guest = (await db.get<GuestModel>('guests').query().fetch())[0];
    expect(guest.phone).toBe('');
    expect(guest.fullName).toBe('');
    expect(warn).toHaveBeenCalled();

    // El push no sube sobres ni vacíos silenciosos: falla con causa `crypto`.
    const failure = classifySyncError(
      (() => {
        try {
          localToRemote('guests', raw(guest) as RawRow);
        } catch (error) {
          return error;
        }
        return new Error('debía lanzar');
      })(),
    );
    expect(failure.kind).toBe('crypto');
    expect(failure.retriable).toBe(false);
    warn.mockRestore();
  });

  test('sin llave (mock/web) la fila queda en claro y sigue funcionando', async () => {
    resetFieldCrypto();
    const db = makeDb();
    const guest = await repo.createGuest(
      db,
      { eventId: EVENT, fullName: 'Ana Pérez', phone: '+34 600 111 222' },
      'u1',
    );
    expect(raw(guest).phone).toBe('+34 600 111 222');
    expect(guest.phone).toBe('+34 600 111 222');
  });

  test('las columnas que se buscan por igualdad siguen en claro (check-in intacto)', async () => {
    installKey();
    const db = makeDb();
    await db.write(async () =>
      db.get<EventModel>('events').create((e) => {
        e._raw.id = EVENT;
        e.ownerId = 'u1';
        e.name = 'Boda';
        e.eventDate = new Date(1000);
        e.mode = 'zen';
        e.guestCount = 0;
        e.isDeleted = false;
        e.lastWriteAt = 1;
      }),
    );
    const provider = await repo.createProvider(
      db,
      { eventId: EVENT, name: 'Foto Luz', category: 'Fotografía', phone: '+34 600 999 000', qrToken: 'QR-abc' },
      'u1',
    );
    expect(isSealed(raw(provider).phone)).toBe(true);
    expect(raw(provider).qr_token).toBe('QR-abc');

    const found = await repo.findProviderByQrToken(db, EVENT, 'QR-abc');
    expect(found?.id).toBe(provider.id);
    expect(found?.phone).toBe('+34 600 999 000');
  });

  test('el sellado de filas viejas convierte lo que estaba en claro y no repite', async () => {
    // Dispositivo que actualiza la app: primero escribe sin llave.
    resetFieldCrypto();
    const db = makeDb();
    const guest = await repo.createGuest(
      db,
      { eventId: EVENT, fullName: 'Ana Pérez', phone: '+34 600 111 222', dietary: 'sin gluten' },
      'u1',
    );
    expect(raw(guest).phone).toBe('+34 600 111 222');

    const data = new Map<string, string>();
    const store = {
      async getItem(key: string) {
        return data.has(key) ? (data.get(key) as string) : null;
      },
      async setItem(key: string, value: string) {
        data.set(key, value);
      },
    };

    // Sin llave no hace nada (y no marca la bandera).
    expect((await sealExistingRows(db, { store })).skipped).toBe(true);
    expect(data.has(DB_SEALED_FLAG_KEY)).toBe(false);

    installKey();
    const report = await sealExistingRows(db, { store });
    expect(report.skipped).toBe(false);
    expect(report.failed).toBe(0);
    expect(report.tables.guests).toBe(1);
    expect(data.get(DB_SEALED_FLAG_KEY)).toBe('v1');

    const sealed = await db.get<GuestModel>('guests').find(guest.id);
    expect(isSealed(raw(sealed).phone)).toBe(true);
    expect(isSealed(raw(sealed).full_name)).toBe(true);
    // El reloj LWW y la fecha de creación no se pisan.
    expect(sealed.lastWriteAt).toBe(guest.lastWriteAt);
    expect(sealed.createdAt.getTime()).toBe(guest.createdAt.getTime());
    // La UI sigue leyendo en claro.
    expect(sealed.phone).toBe('+34 600 111 222');

    // Segunda pasada: la bandera evita volver a recorrer.
    const again = await sealExistingRows(db, { store });
    expect(again.skipped).toBe(true);
    // Salvo que se fuerce.
    const forced = await sealExistingRows(db, { store, force: true });
    expect(forced.skipped).toBe(false);
    expect(forced.rows).toBe(0);
  });

  test('remoteToLocal sella y splitRemoteRows conserva filas sin duplicar sobres', () => {
    installKey();
    const local = remoteToLocal('guests', plainRow('g1'));
    expect(isSealed(local.phone)).toBe(true);
    expect(isSealed(local.full_name)).toBe(true);
    // Idempotente: no se sella un sobre existente.
    const again = remoteToLocal('guests', local);
    expect(again.phone).toBe(local.phone);

    const changes = splitRemoteRows('guests', [plainRow('g1')], new Set());
    expect(isSealed((changes.created[0] as RawRow).phone)).toBe(true);
  });
});
