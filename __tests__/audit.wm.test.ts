import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { synchronize } from '@nozbe/watermelondb/sync';
import { firstValueFrom } from 'rxjs';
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
import { buildTablePull } from '../src/sync/pullPlan';
import { pushableChanges } from '../src/sync/tableScope';
import type { RawRow } from '../src/sync/mapping';
import { observeAuditLogs } from '../src/db/repository';

// Integración con WatermelonDB real (LokiJS) del espejo de auditoría (HITO 41).
// Corre con --forceExit (LokiJS deja un temporizador vivo).

const EVENT = 'e0000000-0000-4000-8000-000000000001';
const OTHER_EVENT = 'e0000000-0000-4000-8000-000000000002';

function makeDb(): Database {
  return new Database({
    adapter: new LokiJSAdapter({
      dbName: `audit-${Math.random()}`,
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

const auditRow = (id: string, atMs: number, over: Partial<RawRow> = {}): RawRow => ({
  id,
  event_id: EVENT,
  actor: 'u0000000-0000-4000-8000-00000000000a',
  action: 'UPDATE',
  entity: 'guests',
  entity_id: 'g0000000-0000-4000-8000-000000000009',
  diff: { old: { rsvp_status: 'pending' }, new: { rsvp_status: 'confirmed' } },
  created_at: new Date(atMs).toISOString(),
  updated_at: new Date(atMs).toISOString(),
  ...over,
});

async function pull(
  db: Database,
  rowsByTable: Partial<Record<string, RawRow[]>>,
): Promise<Record<string, unknown> | null> {
  const changes: Record<string, unknown> = {};
  for (const table of SYNC_TABLES) {
    changes[table] = await buildTablePull(table, rowsByTable[table] ?? [], {
      fetchLocalIds: () => db.get(table).query().fetchIds(),
      fetchDeletedIds: () => db.adapter.getDeletedRecords(table),
    });
  }
  let pushed: Record<string, unknown> | null = null;
  await synchronize({
    database: db,
    pullChanges: async () => ({ changes, timestamp: 9000 }) as never,
    pushChanges: async ({ changes: local }) => {
      pushed = local as Record<string, unknown>;
    },
  });
  return pushed;
}

describe('bitácora en WatermelonDB real', () => {
  test('el pull aplica la bitácora y el diff queda como texto JSON', async () => {
    const db = makeDb();
    await pull(db, { audit_logs: [auditRow('a1', 5000), auditRow('a2', 6000)] });

    const rows = await db.get<AuditLogModel>('audit_logs').query().fetch();
    expect(rows).toHaveLength(2);
    const first = rows.find((r) => r.id === 'a1')!;
    expect(typeof first.diff).toBe('string');
    expect(JSON.parse(first.diff!)).toEqual({
      old: { rsvp_status: 'pending' },
      new: { rsvp_status: 'confirmed' },
    });
    expect(first.createdAt.getTime()).toBe(5000);
    expect(first.updatedAt.getTime()).toBe(5000);
  });

  test('observeAuditLogs ordena por reloj descendente y respeta el tope', async () => {
    const db = makeDb();
    await pull(db, {
      audit_logs: [auditRow('a1', 5000), auditRow('a2', 7000), auditRow('a3', 6000)],
    });

    const rows = await firstValueFrom(observeAuditLogs(db, EVENT, 2));
    expect(rows.map((r) => r.id)).toEqual(['a2', 'a3']);
  });

  test('observeAuditLogs no mezcla la bitácora de otro evento', async () => {
    const db = makeDb();
    await pull(db, {
      audit_logs: [
        auditRow('a1', 5000),
        auditRow('a2', 6000, { event_id: OTHER_EVENT }),
      ],
    });

    const rows = await firstValueFrom(observeAuditLogs(db, EVENT));
    expect(rows.map((r) => r.id)).toEqual(['a1']);
  });

  test('un pull vacío no empuja la bitácora', async () => {
    const db = makeDb();
    const pushed = await pull(db, {});
    expect(pushed?.audit_logs ?? null).toBeNull();
  });

  test('una fila local de auditoría no se empuja: el alcance pull-only la filtra', async () => {
    const db = makeDb();
    await db.write(async () => {
      await db.get<AuditLogModel>('audit_logs').create((row) => {
        row._raw.id = 'local-1';
        row.eventId = EVENT;
        row.actor = 'u1';
        row.action = 'UPDATE';
        row.entity = 'guests';
        row.entityId = 'g1';
        row.diff = '{"old":null}';
        (row._raw as Record<string, unknown>).created_at = 4000;
        (row._raw as Record<string, unknown>).updated_at = 4000;
      });
    });

    const captured = (await pull(db, {})) as Record<string, unknown> | null;
    // Watermelon sí reporta el cambio local...
    expect(captured?.audit_logs).toBeDefined();
    // ...y el motor lo descarta antes de tocar Supabase (RLS no permite escribirla).
    const tables = pushableChanges(captured ?? {}).map(([t]) => t);
    expect(tables).not.toContain('audit_logs');
  });
});
