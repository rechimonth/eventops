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
import { observeEventPayments, observePayments } from '../src/db/repository';
import { summarizePayments } from '../src/payments/summary';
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

  test('observeEventPayments trae todos los cobros del evento y el resumen suma sólo aprobados', async () => {
    const db = makeDb();
    await pull(db, {
      payments: [
        paymentRow('a1', 5000, { status: 'approved', amount: 1000 }),
        paymentRow('a2', 6000, { status: 'approved', amount: 250 }),
        paymentRow('a3', 7000, { status: 'pending', amount: 999 }),
        paymentRow('a4', 8000, { status: 'refunded', amount: 1000 }),
        paymentRow('a5', 8500, { status: 'approved', amount: 500, event_id: OTHER_EVENT }),
      ],
    });

    const mine = await firstValueFrom(observeEventPayments(db, EVENT));
    expect(mine.map((r) => r.id)).toEqual(['a4', 'a3', 'a2', 'a1']);

    const summary = summarizePayments(mine);
    expect(summary.total).toBe(4);
    expect(summary.approved).toBe(2);
    expect(summary.approvedTotals).toEqual([{ currency: 'ARS', amount: 1250 }]);
    expect(summary.counts.refunded).toBe(1);
    expect(summary.counts.pending).toBe(1);
  });

  // HITO 80: lo que el panel muestra tras conciliar depende de que un pull
  // NUEVO traiga el cobro que el servidor acaba de escribir. Se verifica con el
  // pull real y la suscripción real que usa `PaymentsPanel`.
  test('un cobro escrito después de la primera sincronización llega al panel en el pull siguiente', async () => {
    const db = makeDb();
    await pull(db, { payments: [paymentRow('viejo', 5000)] });

    const emissions: string[][] = [];
    const sub = observeEventPayments(db, EVENT).subscribe({
      next: (rows) => emissions.push(rows.map((row) => row.id)),
    });

    await pull(db, {
      payments: [paymentRow('viejo', 5000), paymentRow('conciliado', 9500, { status: 'pending' })],
    });
    sub.unsubscribe();

    const rows = await firstValueFrom(observeEventPayments(db, EVENT));
    expect(rows.map((row) => row.id)).toEqual(['conciliado', 'viejo']);
    expect(emissions[emissions.length - 1]).toEqual(['conciliado', 'viejo']);
    // El pull es idempotente: releer la ventana de solape no duplica el cobro.
    expect(await db.get('payments').query().fetchCount()).toBe(2);
  });
});
