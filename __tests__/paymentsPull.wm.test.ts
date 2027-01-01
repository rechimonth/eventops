import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { hasUnsyncedChanges, synchronize } from '@nozbe/watermelondb/sync';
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
import { buildPullCycle, readLastPulledAt, type PullCycleDeps } from '../src/sync/pullCycle';
import { PAYMENTS_SCOPE } from '../src/sync/pullScope';
import type { RawRow } from '../src/sync/mapping';

// HITO 81: pull dirigido de `payments` con WatermelonDB real (LokiJS).
//
// Lo que se prueba acá no se puede probar con funciones puras:
// - el cobro recién conciliado LLEGA al espejo local con una sola tabla;
// - el cursor global NO avanza (se lee del adaptador, no de un mock);
// - el cambio de otra tabla que quedó en el camino NO se pierde: el siguiente
//   pull completo lo entrega (éste es el daño que un cursor mal cerrado causa);
// - un pull dirigido deja intacto el trabajo local pendiente de subir.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const T1 = T0 + 60_000;
const T2 = T1 + 60_000;

const EVENT = 'e0000000-0000-4000-8000-0000000000e1';

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `scoped-${Math.random()}`,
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

interface FakeRemote {
  rows: Record<string, RawRow[]>;
  queried: string[];
}

function makeRemote(rows: Record<string, RawRow[]>): FakeRemote {
  const queried: string[] = [];
  return { rows, queried };
}

function deps(db: Database, remote: FakeRemote): PullCycleDeps {
  return {
    pageSource: async (table, request) => {
      remote.queried.push(table);
      const after = request.after;
      return (remote.rows[table] ?? [])
        .filter((row) => Number(row.updated_at ?? 0) >= request.sinceMs)
        .filter((row) => {
          if (!after) return true;
          const ms = Number(row.updated_at ?? 0);
          const at = Date.parse(after.updatedAt);
          return ms !== at ? ms > at : String(row.id) > after.id;
        })
        .slice(0, request.limit);
    },
    localStateFor: (table) => ({
      fetchLocalIds: () => db.get(table).query().fetchIds(),
      fetchDeletedIds: () => db.adapter.getDeletedRecords(table),
    }),
  };
}

/** Un `synchronize` con el mismo contrato que usa `syncEngine` según el alcance. */
async function runCycle(
  db: Database,
  remote: FakeRemote,
  options: {
    scope: typeof PAYMENTS_SCOPE | null;
    startedAtMs: number;
    push?: (changes: unknown) => Promise<void>;
  },
) {
  const pull = () => async ({ lastPulledAt }: { lastPulledAt: number | null }) => {
    const cycle = await buildPullCycle(deps(db, remote), {
      lastPulledAt: lastPulledAt ?? null,
      scope: options.scope,
      startedAtMs: options.startedAtMs,
    });
    return { changes: cycle.changes as never, timestamp: cycle.timestamp };
  };
  await synchronize({
    database: db,
    pullChanges: pull() as never,
    // El motor NO declara pushChanges en modo dirigido (ver pullScope.ts).
    pushChanges: options.scope === null && options.push ? options.push : undefined,
  });
}

function eventRow(): RawRow {
  return {
    id: EVENT,
    owner_id: 'u1',
    name: 'Boda',
    event_date: T0,
    mode: 'planning',
    guest_count: 0,
    is_deleted: false,
    last_write_at: T0,
    created_at: T0,
    updated_at: T0,
  };
}

function guestRow(id: string, updatedAt: number): RawRow {
  return {
    id,
    event_id: EVENT,
    full_name: `Invitado ${id}`,
    rsvp_status: 'pending',
    is_deleted: false,
    last_write_at: updatedAt,
    created_at: updatedAt,
    updated_at: updatedAt,
  };
}

function paymentRow(id: string, updatedAt: number): RawRow {
  return {
    id,
    event_id: EVENT,
    status: 'approved',
    status_detail: 'accredited',
    amount: 15000,
    currency: 'ARS',
    mp_last_updated: updatedAt,
    received_at: updatedAt,
    updated_at: updatedAt,
  };
}

describe('pull dirigido de payments (WatermelonDB real)', () => {
  test('trae el cobro, deja el cursor donde estaba y no pierde el cambio de otra tabla', async () => {
    const db = makeDb();
    const remote = makeRemote({ events: [eventRow()], guests: [guestRow('g1', T0)] });

    // 1) Primer sync: ciclo completo. Es el que fija el cursor.
    await runCycle(db, remote, { scope: null, startedAtMs: T1 });
    expect(await readLastPulledAt(db.adapter as never)).toBe(T0);
    expect(await db.get('guests').query().fetch()).toHaveLength(1);

    // 2) El servidor escribe: un cobro conciliado Y una edición de invitado.
    remote.rows.payments = [paymentRow('p1', T1)];
    remote.rows.guests = [guestRow('g1', T0), guestRow('g2', T1)];
    remote.queried.length = 0;

    // 3) Refresco dirigido, como el que dispara "Conciliar cobros".
    await runCycle(db, remote, { scope: PAYMENTS_SCOPE, startedAtMs: T2 });

    expect(Array.from(new Set(remote.queried))).toEqual(['payments']);
    expect((await db.get('payments').query().fetch()).map((r) => r.id)).toEqual(['p1']);
    // La otra tabla no se tocó en este ciclo...
    expect((await db.get('guests').query().fetch()).map((r) => r.id).sort()).toEqual(['g1']);
    // ...y el cursor global no avanzó: por eso el próximo ciclo la puede ver.
    expect(await readLastPulledAt(db.adapter as never)).toBe(T0);

    // 4) Ciclo completo siguiente: el invitado g2 llega (no hubo hueco).
    await runCycle(db, remote, { scope: null, startedAtMs: T2 + 1000 });
    expect(
      (await db.get('guests').query().fetch()).map((r) => r.id).sort(),
    ).toEqual(['g1', 'g2']);
    expect(await readLastPulledAt(db.adapter as never)).toBe(T1);
    // El cobro no se duplica.
    expect(await db.get('payments').query().fetch()).toHaveLength(1);
  });

  test('sin cursor previo no hay pull dirigido: el motor cae al ciclo completo', async () => {
    const db = makeDb();
    expect(await readLastPulledAt(db.adapter as never)).toBeNull();

    const remote = makeRemote({
      events: [eventRow()],
      guests: [guestRow('g1', T0)],
      payments: [paymentRow('p1', T0)],
    });
    // Un pull dirigido en esta situación devolvería cursor 0 (inválido para
    // WatermelonDB) o avanzaría sin haber leído el resto: por eso no se intenta.
    await runCycle(db, remote, { scope: null, startedAtMs: T1 - 1 });
    expect(await db.get('guests').query().fetch()).toHaveLength(1);
    expect(await db.get('payments').query().fetch()).toHaveLength(1);
  });

  test('el pull dirigido no marca como sincronizado el trabajo local pendiente', async () => {
    const db = makeDb();
    const remote = makeRemote({ events: [eventRow()] });
    await runCycle(db, remote, { scope: null, startedAtMs: T1 });

    const pending = await db.write(async () =>
      db.get<GuestModel>('guests').create((g) => {
        g._raw.id = 'local-1';
        g.eventId = EVENT;
        g.fullName = 'Creado sin conexión';
        g.rsvp = 'pending';
        g.isDeleted = false;
        g.lastWriteAt = T1;
      }),
    );
    expect(pending._raw._status).toBe('created');

    remote.rows.payments = [paymentRow('p1', T1)];
    await runCycle(db, remote, { scope: PAYMENTS_SCOPE, startedAtMs: T2 });

    const after = await db.get<GuestModel>('guests').find('local-1');
    expect(after._raw._status).toBe('created');
    expect(await hasUnsyncedChanges({ database: db })).toBe(true);
  });

  test('guardarraíl: un pushChanges que no sube nada marcaría lo pendiente como sincronizado', async () => {
    // Documenta la razón por la que el motor omite la fase de push en modo
    // dirigido: WatermelonDB marca TODO cambio local como sincronizado apenas la
    // callback devuelve. Si alguien "simplifica" pasando una callback vacía, el
    // trabajo offline se descarta en silencio.
    const db = makeDb();
    const remote = makeRemote({ events: [eventRow()] });
    await runCycle(db, remote, { scope: null, startedAtMs: T1 });

    const pending = await db.write(async () =>
      db.get<GuestModel>('guests').create((g) => {
        g._raw.id = 'local-2';
        g.eventId = EVENT;
        g.fullName = 'Creado sin conexión';
        g.rsvp = 'pending';
        g.isDeleted = false;
        g.lastWriteAt = T1;
      }),
    );
    expect(pending._raw._status).toBe('created');

    const uploaded: unknown[] = [];
    await runCycle(db, remote, {
      scope: null,
      startedAtMs: T2,
      push: async (changes) => {
        uploaded.push(changes);
      },
    });

    const after = await db.get<GuestModel>('guests').find('local-2');
    expect(uploaded.length).toBeGreaterThan(0);
    expect(after._raw._status).toBe('synced');
  });
});
