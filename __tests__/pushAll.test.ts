import { pushAllChanges, type PendingRetry, type PushAllClient } from '../src/sync/pushAll';
import type { RawRow, SyncTable } from '../src/sync/mapping';

const NOW = '2026-12-22T04:00:00.000Z';

function recordingClient(error?: unknown) {
  const upserts: Array<{ table: SyncTable; rows: RawRow[] }> = [];
  const deletes: Array<{ table: SyncTable; ids: string[]; patch: unknown }> = [];
  const client: PushAllClient = {
    upsert: async (table, rows) => {
      upserts.push({ table, rows });
      return { error: error ?? null };
    },
    softDelete: async (table, ids, patch) => {
      deletes.push({ table, ids, patch });
      return { error: error ?? null };
    },
  };
  return { client, upserts, deletes };
}

describe('push completo ordenado (HITO 42)', () => {
  test('empuja events antes que sus hijos aunque el objeto llegue desordenado', async () => {
    const { client, upserts } = recordingClient();
    const order: SyncTable[] = [];

    await pushAllChanges(
      {
        timeline_nodes: { created: [{ id: 'tn1', event_id: 'e1' }] },
        guests: { created: [{ id: 'g1', event_id: 'e1' }] },
        events: { created: [{ id: 'e1', owner_id: 'u1' }] },
        providers: { created: [{ id: 'p1', event_id: 'e1' }] },
      },
      {
        upsert: async (table, rows) => {
          order.push(table);
          return client.upsert(table, rows);
        },
        softDelete: client.softDelete,
      },
      { now: NOW, writer: 'u1', userId: 'u1' },
    );

    expect(order).toEqual(['events', 'guests', 'providers', 'timeline_nodes']);
    expect(upserts.map((u) => u.table)).toEqual(order);
  });

  test('nunca empuja audit_logs (pull-only) y completa owner_id en events', async () => {
    const { client, upserts } = recordingClient();

    await pushAllChanges(
      {
        audit_logs: { created: [{ id: 'a1' }] },
        events: { created: [{ id: 'e1' }] },
      },
      client,
      { now: NOW, writer: 'u1', userId: 'u1' },
    );

    expect(upserts.map((u) => u.table)).toEqual(['events']);
    expect(upserts[0].rows[0]).toMatchObject({ id: 'e1', owner_id: 'u1', updated_at: NOW });
  });

  test('un lote reintentable fallido se encola completo y aborta el push', async () => {
    const { client } = recordingClient({
      code: '23503',
      message: 'insert or update violates foreign key constraint',
    });
    const queued: PendingRetry[] = [];

    await expect(
      pushAllChanges(
        {
          events: { created: [{ id: 'e1' }] },
          guests: { created: [{ id: 'g1', event_id: 'e1' }, { id: 'g2', event_id: 'e1' }] },
        },
        client,
        { now: NOW, userId: 'u1', enqueue: (rec) => void queued.push(rec) },
      ),
    ).rejects.toMatchObject({ code: '23503' });

    expect(queued.map((q) => q.table)).toEqual(['events']);
    expect(queued[0].op).toBe('upsert');
  });

  test('HITO 86: un fallo no reintentable (RLS) no encola y se reporta como rechazado', async () => {
    const { client } = recordingClient({
      code: '42501',
      message: 'new row violates row-level security policy',
    });
    const queued: PendingRetry[] = [];

    const result = await pushAllChanges(
      { events: { created: [{ id: 'e1' }] } },
      client,
      { now: NOW, userId: 'u1', enqueue: (rec) => void queued.push(rec) },
    );

    expect(queued).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ table: 'events', id: 'e1', op: 'upsert' });
    expect(result).toMatchObject({ rows: 0, deletes: 0 });
  });

  test('el borrado local viaja como soft delete por ids, nunca como upsert', async () => {
    const { client, upserts, deletes } = recordingClient();

    const result = await pushAllChanges(
      { guests: { created: [], updated: [], deleted: ['g1', 'g2'] } },
      client,
      { now: NOW, userId: 'u1' },
    );

    expect(upserts).toEqual([]);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({ table: 'guests', ids: ['g1', 'g2'] });
    expect(deletes[0].patch).toMatchObject({ is_deleted: true, updated_at: NOW });
    expect(result).toMatchObject({ deletes: 2, rows: 0 });
  });

  test('un soft delete reintentable fallido encola op soft-delete', async () => {
    const { client } = recordingClient({ message: 'network request failed' });
    const queued: PendingRetry[] = [];

    await expect(
      pushAllChanges(
        { guests: { deleted: ['g1'] } },
        client,
        { now: NOW, userId: 'u1', enqueue: (rec) => void queued.push(rec) },
      ),
    ).rejects.toBeDefined();

    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ table: 'guests', op: 'soft-delete', payload: { id: 'g1' } });
  });

  test('respeta el tamaño de lote y reporta filas empujadas', async () => {
    const { client, upserts } = recordingClient();
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `g${i}`, event_id: 'e1' }));

    const result = await pushAllChanges(
      { guests: { created: rows } },
      client,
      { now: NOW, userId: 'u1', batchSize: 2 },
    );

    expect(upserts.map((u) => u.rows.length)).toEqual([2, 2, 1]);
    expect(result).toMatchObject({ rows: 5, tables: ['guests'] });
  });

  test('HITO 43: ordena providers por depends_on aunque el padre caiga en un lote posterior', async () => {
    // Cliente que aplica la FK de `providers.depends_on` entre lotes.
    const seenProviders = new Set<string>();
    const pushedIds: string[] = [];
    const client: PushAllClient = {
      upsert: async (table, rows) => {
        if (table === 'providers') {
          for (const row of rows) {
            const dep = row.depends_on;
            if (typeof dep === 'string' && !seenProviders.has(dep)) {
              return { error: { code: '23503', message: 'FK providers.depends_on' } };
            }
          }
          for (const row of rows) {
            seenProviders.add(String(row.id));
            pushedIds.push(String(row.id));
          }
        }
        return { error: null };
      },
      softDelete: async () => ({ error: null }),
    };

    // El hijo se creó primero en local: llega antes que su padre.
    const providers = [
      { id: 'p3', event_id: 'e1', depends_on: 'p2' },
      { id: 'p1', event_id: 'e1' },
      { id: 'p2', event_id: 'e1', depends_on: 'p1' },
    ];

    // batchSize 1 fuerza que cada proveedor viaje en su propio request: sin el
    // orden intra-tabla, `p3` fallaría contra `p2` todavía inexistente.
    const result = await pushAllChanges(
      { events: { created: [{ id: 'e1', owner_id: 'u1' }] }, providers: { created: providers } },
      client,
      { now: NOW, userId: 'u1', batchSize: 1 },
    );

    expect(pushedIds).toEqual(['p1', 'p2', 'p3']);
    expect(result).toMatchObject({ rows: 4 });
  });
});
