import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { synchronize } from '@nozbe/watermelondb/sync';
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
import { pushAllChanges, type ChangeSet, type PushAllClient } from '../src/sync/pushAll';
import {
  createRejectedCollector,
  deletedRejectEntry,
  partitionUnchangedRejects,
  type RejectedSummary,
} from '../src/sync/rejectedRows';
import { readFileSync } from 'fs';
import { join } from 'path';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 86: prueba con WatermelonDB real (LokiJS) de lo que no se puede probar con
// funciones puras: que una fila que el servidor rechaza para siempre **no
// bloquea** el resto del trabajo pendiente del dispositivo.
//
// Es exactamente el daño que existía: `pushChanges` lanzaba, WatermelonDB no
// marcaba NADA como sincronizado, y la misma fila volvía a fallar en cada ciclo
// dejando sin subir a todos los demás cambios locales. El control negativo
// reproduce ese comportamiento para que la regresión no vuelva sin avisar.

const NOW = '2026-12-27T04:00:00.000Z';
const USER = 'u-1';
const RLS = { code: '42501', message: 'new row violates row-level security policy' };

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `wm-rejected-${Math.random()}`,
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

const emptyPull = { changes: {}, timestamp: 1000 } as never;

/** Servidor falso: rechaza para siempre al invitado llamado `POISON`. */
const POISON = 'Venenoso';

function fakeServer() {
  const upserts: Array<{ table: string; ids: string[] }> = [];
  const client: PushAllClient = {
    upsert: async (table, rows) => {
      upserts.push({ table, ids: rows.map((r) => String(r.id)) });
      if (table === 'guests' && rows.some((r) => r.full_name === POISON)) {
        return { error: RLS };
      }
      return { error: null };
    },
    softDelete: async () => ({ error: null }),
  };
  return { client, upserts };
}

/**
 * Misma composición que el `pushChanges` del motor (HITO 86): particiona las
 * filas ya rechazadas con el mismo payload, empuja el resto y declara los
 * rechazos con `experimentalRejectedIds` en vez de lanzar.
 */
async function pushLikeEngine(
  client: PushAllClient,
  changes: Record<string, ChangeSet>,
  previous: RejectedSummary | null,
): Promise<{ experimentalRejectedIds: Record<string, string[]>; summary: RejectedSummary }> {
  const collector = createRejectedCollector();
  const partitioned = partitionUnchangedRejects(changes, previous);
  for (const entry of partitioned.carried) collector.carry(entry);

  await pushAllChanges(partitioned.changes as unknown as Record<string, ChangeSet>, client, {
    now: NOW,
    writer: USER,
    userId: USER,
    onRejected: (table, row, error, op) => {
      const now = Date.now();
      if (op === 'soft-delete') {
        collector.carry(deletedRejectEntry(String(table), String(row.id ?? ''), error, now));
        return;
      }
      collector.reject(String(table), row, error, now);
    },
  });

  return { experimentalRejectedIds: collector.rejectedIds(), summary: collector.summary() };
}

async function seed(db: Database) {
  const event = await repo.createEvent(
    db,
    { ownerId: USER, name: 'Boda', eventDate: new Date(Date.parse('2027-01-15T12:00:00.000Z')) },
    USER,
  );
  const good = await repo.createGuest(db, { eventId: event.id, fullName: 'Ana' }, USER);
  const poison = await repo.createGuest(db, { eventId: event.id, fullName: POISON }, USER);
  return { event, good, poison };
}

async function statusOf(db: Database, table: string, id: string): Promise<string> {
  const record = await db.get(table).find(id);
  return (record._raw as { _status?: string })._status ?? '';
}

describe('HITO 86: una fila veneno no bloquea el outbox', () => {
  test('el resto del trabajo pendiente se sincroniza y la fila veneno queda pendiente', async () => {
    const db = makeDb();
    const { event, good, poison } = await seed(db);
    const { client } = fakeServer();

    let summary: RejectedSummary | null = null;
    let rejectedIds: Record<string, string[]> = {};

    await synchronize({
      database: db,
      pullChanges: async () => emptyPull,
      pushChanges: async ({ changes }) => {
        const result = await pushLikeEngine(
          client,
          changes as unknown as Record<string, ChangeSet>,
          summary,
        );
        rejectedIds = result.experimentalRejectedIds;
        summary = result.summary;
        return { experimentalRejectedIds: result.experimentalRejectedIds };
      },
    });

    // Lo importante: el evento y el invitado sano SÍ subieron.
    expect(await statusOf(db, 'events', event.id)).toBe('synced');
    expect(await statusOf(db, 'guests', good.id)).toBe('synced');
    // Y el veneno sigue sucio (no se perdió el dato ni se marcó como enviado).
    expect(await statusOf(db, 'guests', poison.id)).toBe('created');

    expect(rejectedIds).toEqual({ guests: [poison.id] });
    expect(summary).toMatchObject({ total: 1, byTable: { guests: 1 } });
    expect(summary!.items[0]).toMatchObject({ table: 'guests', id: poison.id, kind: 'forbidden' });
    // El rechazo no guarda el nombre del invitado (sin PII en el registro).
    expect(JSON.stringify(summary)).not.toContain(POISON);
  });

  test('la segunda corrida no vuelve a mandar la fila veneno ni bloquea lo demás', async () => {
    const db = makeDb();
    const { event, good, poison } = await seed(db);
    const { client, upserts } = fakeServer();

    let summary: RejectedSummary | null = null;
    const run = () =>
      synchronize({
        database: db,
        pullChanges: async () => emptyPull,
        pushChanges: async ({ changes }) => {
          const result = await pushLikeEngine(
            client,
            changes as unknown as Record<string, ChangeSet>,
            summary,
          );
          summary = result.summary;
          return { experimentalRejectedIds: result.experimentalRejectedIds };
        },
      });

    await run();
    const firstRun = upserts.length;
    expect(firstRun).toBeGreaterThan(0);

    upserts.length = 0;
    // Mismo registro persistido que usaría el motor en el siguiente ciclo.
    await run();

    // Sin cambios locales nuevos no hay nada que reenviar: la fila veneno se
    // omite por su huella y no se martillea el servidor.
    expect(upserts).toEqual([]);
    expect(await statusOf(db, 'guests', poison.id)).toBe('created');
    expect(await statusOf(db, 'guests', good.id)).toBe('synced');
    expect(await statusOf(db, 'events', event.id)).toBe('synced');
    expect(summary).toMatchObject({ total: 1 });
  });

  test('si el organizador corrige la fila, se reintenta sola y sube', async () => {
    const db = makeDb();
    const { poison } = await seed(db);
    const { client, upserts } = fakeServer();

    let summary: RejectedSummary | null = null;
    const run = () =>
      synchronize({
        database: db,
        pullChanges: async () => emptyPull,
        pushChanges: async ({ changes }) => {
          const result = await pushLikeEngine(
            client,
            changes as unknown as Record<string, ChangeSet>,
            summary,
          );
          summary = result.summary;
          return { experimentalRejectedIds: result.experimentalRejectedIds };
        },
      });

    await run();
    expect(await statusOf(db, 'guests', poison.id)).toBe('created');

    // El usuario corrige el nombre: la huella cambia.
    await db.write(async () => poison.update((g) => (g.fullName = 'Ana María')));
    upserts.length = 0;
    await run();

    expect(upserts.map((u) => u.table)).toContain('guests');
    expect(await statusOf(db, 'guests', poison.id)).toBe('synced');
    expect(summary!.total).toBe(0);
  });

  test('control negativo: un push que lanza deja todo pendiente (el bloqueo que se corrigió)', async () => {
    const db = makeDb();
    const { good, poison } = await seed(db);
    const { client } = fakeServer();

    await expect(
      synchronize({
        database: db,
        pullChanges: async () => emptyPull,
        // Así se comportaba el motor antes del HITO 86: el primer rechazo
        // permanente aborta el push completo.
        pushChanges: async ({ changes }) => {
          const sets = changes as unknown as Record<string, ChangeSet>;
          for (const set of Object.values(sets)) {
            const rows = [...(set.created ?? []), ...(set.updated ?? [])];
            if (rows.length === 0) continue;
            const { error } = await client.upsert('guests', rows);
            if (error) throw error;
          }
        },
      }),
    ).rejects.toBeTruthy();

    // Ambos invitados quedan sin subir: el sano está bloqueado por el veneno.
    expect(await statusOf(db, 'guests', good.id)).toBe('created');
    expect(await statusOf(db, 'guests', poison.id)).toBe('created');
  });
});

describe('HITO 86: contrato de cableado del motor', () => {
  const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');

  test('el motor declara los rechazos y no lanza por un fallo permanente', () => {
    const engine = read('src/sync/syncEngine.ts');
    expect(engine).toContain('experimentalRejectedIds');
    expect(engine).toContain('partitionUnchangedRejects(');
    expect(engine).toContain('readRejected(');
    expect(engine).toContain('createRejectedCollector(');
    // El resumen viaja en el resultado para que el semáforo lo muestre.
    expect(engine).toContain('outcome.rejected = pushRejected');
  });

  test('el registro se persiste en el bucle compartido y es del inquilino', () => {
    expect(read('src/sync/sharedLoop.ts')).toContain('recordRejected(');
    expect(read('src/db/localTenant.ts')).toContain('REJECTED_KEY');
    expect(read('src/sync/SyncSemaphore.tsx')).toContain('Reintentar rechazados');
  });
});
