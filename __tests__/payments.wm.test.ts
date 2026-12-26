import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { synchronize } from '@nozbe/watermelondb/sync';
import { firstValueFrom } from 'rxjs';
import { schema, SYNC_TABLES } from '../src/db/watermelonSchema';
import {
  AuditLogModel,
  BudgetItemModel,
  EventModel,
  GuestModel,
  PaymentModel,
  ProviderModel,
  TimelineNodeModel,
} from '../src/db/models';
import { buildTablePull } from '../src/sync/pullPlan';
import { observePayments } from '../src/db/repository';
import type { RawRow } from '../src/sync/mapping';

// HITO 73: el pull real (WatermelonDB + LokiJS) aplica los cobros de la vista
// public.payments al espejo local. Corre con --forceExit (LokiJS deja timers).

const EVENT = 'e0000000-0000-4000-8000-000000000001';
const OTHER_EVENT = 'e0000000-0000-4000-8000-000000000002';

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `payments-${Math.random()}`,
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

const paymentRow = (id: string, atMs: number, over: Partial<RawRow> = {}): RawRow => ({
  id,
  event_id: EVENT,
  status: 'approved',
  status_detail: 'accredited',
  amount: 1500.5,
  currency: 'ARS',
  mp_last_updated: new Date(atMs).toISOString(),
  received_at: new Date(atMs).toISOString(),
  updated_at: new Date(atMs).toISOString(),
  ...over,
});

async function pull(db: Database, rowsByTable: Partial<Record<string, RawRow[]>>) {
  const changes: Record<string, unknown> = {};
  for (const table of SYNC_TABLES) {
    changes[table] = await buildTablePull(table, rowsByTable[table] ?? [], {
      fetchLocalIds: () => db.get(table).query().fetchIds(),
      fetchDeletedIds: () => db.adapter.getDeletedRecords(table),
    });
  }
  await synchronize({
    database: db,
    pullChanges: async () => ({ changes, timestamp: 9000 }) as never,
    pushChanges: async () => {},
  });
}

describe('cobros en WatermelonDB real', () => {
  test('el pull aplica los pagos con fechas numéricas y amount numérico', async () => {
    const db = makeDb();
    await pull(db, { payments: [paymentRow('700100200300', 5000)] });

    const rows = await db.get<PaymentModel>('payments').query().fetch();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('700100200300');
    expect(rows[0].eventId).toBe(EVENT);
    expect(rows[0].status).toBe('approved');
    expect(rows[0].amount).toBe(1500.5);
    expect(rows[0].currency).toBe('ARS');
    expect(rows[0].mpLastUpdated).toBe(5000);
    expect(rows[0].receivedAt.getTime()).toBe(5000);
  });

  test('un pago actualizado se aplica sin duplicar la fila', async () => {
    const db = makeDb();
    await pull(db, { payments: [paymentRow('700100200300', 5000)] });
    await pull(db, {
      payments: [paymentRow('700100200300', 6000, { status: 'refunded', status_detail: null })],
    });

    const rows = await db.get<PaymentModel>('payments').query().fetch();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('refunded');
    expect(rows[0].statusDetail ?? null).toBeNull();
    expect(rows[0].updatedAt.getTime()).toBe(6000);
  });

  test('observePayments separa por evento y ordena por recepción descendente', async () => {
    const db = makeDb();
    await pull(db, {
      payments: [
        paymentRow('p-old', 5000),
        paymentRow('p-new', 7000, { status: 'pending' }),
        paymentRow('p-other', 8000, { event_id: OTHER_EVENT }),
      ],
    });

    const mine = await firstValueFrom(observePayments(db, EVENT));
    expect(mine.map((r) => r.id)).toEqual(['p-new', 'p-old']);

    const other = await firstValueFrom(observePayments(db, OTHER_EVENT));
    expect(other.map((r) => r.id)).toEqual(['p-other']);
  });
});
