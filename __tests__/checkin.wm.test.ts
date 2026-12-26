import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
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

// Check-in por QR contra WatermelonDB real (LokiJS): el mismo código que usa la
// UI en producción, sin Supabase. Corre con --forceExit (LokiJS deja timers).

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `checkin-${Math.random()}`,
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

async function seed(db: Database, opts: { status?: string; qrToken?: string; name?: string } = {}) {
  const event = await repo.createEvent(db, { ownerId: 'u1', name: 'Boda', eventDate: new Date(1000) }, 'u1');
  const provider = await repo.createProvider(
    db,
    {
      eventId: event.id,
      name: opts.name ?? 'Foto Luz',
      category: 'Fotografía',
      qrToken: opts.qrToken ?? 'QR-1',
    },
    'u1',
  );
  if (opts.status && opts.status !== provider.status) {
    await db.write(async () =>
      provider.update((p) => {
        p.status = opts.status as string;
      }),
    );
  }
  return { event, provider };
}

describe('check-in por QR (offline-first, WatermelonDB)', () => {
  test('encuentra por token y avanza un estado, sellando LWW', async () => {
    const db = makeDb();
    const { event } = await seed(db, { status: 'pending' });

    const before = Date.now();
    const result = await repo.checkInProviderByQr(db, event.id, 'QR-1', 'u-checkin');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.kind).toBe('advance');
    expect(result.status).toBe('confirmed');
    expect(result.provider.status).toBe('confirmed');
    expect(result.provider.lastWriter).toBe('u-checkin');
    expect(result.provider.lastWriteAt).toBeGreaterThanOrEqual(before);
  });

  test('recorta espacios del token escaneado', async () => {
    const db = makeDb();
    const { event } = await seed(db, { qrToken: 'QR-9', status: 'pending' });
    const result = await repo.checkInProviderByQr(db, event.id, '  QR-9  ', 'u1');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.status).toBe('confirmed');
  });

  test('un token de otro evento no se puede operar desde acá', async () => {
    const db = makeDb();
    const { event } = await seed(db, { qrToken: 'QR-A' });
    const other = await repo.createEvent(db, { ownerId: 'u2', name: 'Otra', eventDate: new Date(2000) }, 'u2');

    const result = await repo.checkInProviderByQr(db, other.id, 'QR-A', 'u2');
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });

  test('token inexistente o vacío devuelve not_found sin escribir', async () => {
    const db = makeDb();
    const { event } = await seed(db, { qrToken: 'QR-1', status: 'pending' });

    expect(await repo.checkInProviderByQr(db, event.id, 'NO-EXISTE', 'u1')).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(await repo.checkInProviderByQr(db, event.id, '   ', 'u1')).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  test('late y cancelled se rechazan y NO vuelven a pending', async () => {
    for (const status of ['late', 'cancelled']) {
      const db = makeDb();
      const { event, provider } = await seed(db, { status, qrToken: 'QR-T' });

      const result = await repo.checkInProviderByQr(db, event.id, 'QR-T', 'u1');
      expect(result).toEqual({ ok: false, reason: 'terminal', status });

      const reloaded = await db.get<ProviderModel>('providers').find(provider.id);
      expect(reloaded.status).toBe(status);
    }
  });

  test('un estado desconocido se reporta y no se toca', async () => {
    const db = makeDb();
    const { event, provider } = await seed(db, { status: 'zzz', qrToken: 'QR-Z' });

    const result = await repo.checkInProviderByQr(db, event.id, 'QR-Z', 'u1');
    expect(result).toEqual({ ok: false, reason: 'unknown', status: 'zzz' });

    const reloaded = await db.get<ProviderModel>('providers').find(provider.id);
    expect(reloaded.status).toBe('zzz');
  });

  test('done no cambia ni vuelve a escribir', async () => {
    const db = makeDb();
    const { event, provider } = await seed(db, { status: 'done', qrToken: 'QR-D' });
    const before = provider.lastWriteAt;

    const result = await repo.checkInProviderByQr(db, event.id, 'QR-D', 'u1');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.kind).toBe('done');
      expect(result.status).toBe('done');
    }

    const reloaded = await db.get<ProviderModel>('providers').find(provider.id);
    expect(reloaded.status).toBe('done');
    expect(reloaded.lastWriteAt).toBe(before);
  });

  test('un proveedor borrado (soft delete) no se puede hacer check-in', async () => {
    const db = makeDb();
    const { event, provider } = await seed(db, { status: 'pending', qrToken: 'QR-X' });
    await repo.softDeleteRecord(db, 'providers', provider.id);

    const result = await repo.checkInProviderByQr(db, event.id, 'QR-X', 'u1');
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });
});
