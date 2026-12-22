import { drainRetryQueue, type RetryClient, type RetryRecord, type RetryStore } from '../src/sync/retryDrain';
import { MAX_ATTEMPTS } from '../src/sync/backoff';

const NOW = 1_000_000;

function rec(over: Partial<RetryRecord> = {}): RetryRecord {
  return {
    id: 'q1',
    table: 'guests',
    op: 'upsert',
    payload: { id: 'row-1', full_name: 'Ana' },
    attempts: 0,
    nextRetryAt: NOW - 1,
    ...over,
  };
}

function fakeStore(records: RetryRecord[]) {
  const state = { active: [...records], dead: [] as RetryRecord[] };
  const store: RetryStore = {
    due: async (now) =>
      state.active.filter((r) => r.nextRetryAt <= now && r.attempts < MAX_ATTEMPTS),
    remove: async (id) => {
      state.active = state.active.filter((r) => r.id !== id);
    },
    reschedule: async (r) => {
      state.active = state.active.map((x) => (x.id === r.id ? r : x));
    },
    deadLetter: async (r) => {
      state.dead.push(r);
      state.active = state.active.filter((x) => x.id !== r.id);
    },
  };
  return { store, state };
}

function fakeClient(fail = false) {
  const calls: Array<{ method: 'upsert' | 'softDelete'; args: any[] }> = [];
  const client: RetryClient = {
    upsert: async (table, row) => {
      calls.push({ method: 'upsert', args: [table, row] });
      return { error: fail ? new Error('net down') : null };
    },
    softDelete: async (table, id, patch) => {
      calls.push({ method: 'softDelete', args: [table, id, patch] });
      return { error: fail ? new Error('net down') : null };
    },
  };
  return { client, calls };
}

describe('drenaje de la cola de reintentos (HITO 4)', () => {
  test('upsert exitoso: sube la fila y la quita de la cola', async () => {
    const { store, state } = fakeStore([rec()]);
    const { client, calls } = fakeClient();

    const res = await drainRetryQueue(store, client, NOW);

    expect(res).toMatchObject({ attempted: 1, succeeded: 1, rescheduled: 0, deadLettered: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('upsert');
    expect(calls[0].args).toEqual(['guests', { id: 'row-1', full_name: 'Ana' }]);
    expect(state.active).toHaveLength(0);
  });

  test('soft-delete exitoso: hace update { is_deleted: true } por id, nunca DELETE', async () => {
    const { store, state } = fakeStore([
      rec({ id: 'q2', op: 'soft-delete', payload: { id: 'row-9' } }),
    ]);
    const { client, calls } = fakeClient();

    const res = await drainRetryQueue(store, client, NOW);

    expect(res.succeeded).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('softDelete');
    expect(calls[0].args[0]).toBe('guests');
    expect(calls[0].args[1]).toBe('row-9');
    expect(calls[0].args[2]).toMatchObject({ is_deleted: true });
    expect(calls[0].args[2].updated_at).toBe(new Date(NOW).toISOString());
    expect(state.active).toHaveLength(0);
  });

  test('fallo con intentos restantes: reprograma con backoff, no elimina', async () => {
    const { store, state } = fakeStore([rec({ attempts: 2 })]);
    const { client } = fakeClient(true);

    const res = await drainRetryQueue(store, client, NOW);

    expect(res).toMatchObject({ attempted: 1, succeeded: 0, rescheduled: 1, deadLettered: 0 });
    expect(res.errors).toHaveLength(1);
    expect(state.active).toHaveLength(1);
    expect(state.active[0].attempts).toBe(3);
    expect(state.active[0].nextRetryAt).toBeGreaterThan(NOW);
  });

  test('fallo al agotar MAX_ATTEMPTS: pasa a dead-letter, no se descarta en silencio', async () => {
    const { store, state } = fakeStore([rec({ attempts: MAX_ATTEMPTS - 1 })]);
    const { client } = fakeClient(true);

    const res = await drainRetryQueue(store, client, NOW);

    expect(res).toMatchObject({ attempted: 1, deadLettered: 1, rescheduled: 0, succeeded: 0 });
    expect(state.active).toHaveLength(0);
    expect(state.dead).toHaveLength(1);
    expect(state.dead[0].id).toBe('q1');
  });

  test('solo procesa registros vencidos y por debajo de MAX_ATTEMPTS', async () => {
    const { store } = fakeStore([
      rec({ id: 'due', nextRetryAt: NOW - 1 }),
      rec({ id: 'future', nextRetryAt: NOW + 60_000 }),
      rec({ id: 'exhausted', attempts: MAX_ATTEMPTS }),
    ]);
    const { client, calls } = fakeClient();

    const res = await drainRetryQueue(store, client, NOW);

    expect(res.attempted).toBe(1);
    expect(calls).toHaveLength(1);
  });

  test('procesa varios registros de forma independiente', async () => {
    const { store, state } = fakeStore([
      rec({ id: 'a' }),
      rec({ id: 'b', attempts: MAX_ATTEMPTS - 1 }),
    ]);
    const { client } = fakeClient(true);

    const res = await drainRetryQueue(store, client, NOW);

    expect(res.attempted).toBe(2);
    expect(res.rescheduled).toBe(1);
    expect(res.deadLettered).toBe(1);
    expect(state.dead.map((r) => r.id)).toEqual(['b']);
    expect(state.active.map((r) => r.id)).toEqual(['a']);
  });

  test('una excepción del cliente cuenta como fallo y se reprograma', async () => {
    const { store, state } = fakeStore([rec()]);
    const client: RetryClient = {
      upsert: async () => {
        throw new Error('boom');
      },
      softDelete: async () => ({ error: null }),
    };

    const res = await drainRetryQueue(store, client, NOW);

    expect(res.rescheduled).toBe(1);
    expect(state.active).toHaveLength(1);
  });

  test('cola vacía: no hace llamadas', async () => {
    const { store } = fakeStore([]);
    const { client, calls } = fakeClient();

    const res = await drainRetryQueue(store, client, NOW);

    expect(res).toMatchObject({ attempted: 0, succeeded: 0 });
    expect(calls).toHaveLength(0);
  });

  test('HITO 42: drena el padre antes que el hijo aunque el hijo esté primero', async () => {
    const { store, state } = fakeStore([
      rec({ id: 'child', table: 'guests', payload: { id: 'g1', event_id: 'e1' } }),
      rec({ id: 'parent', table: 'events', payload: { id: 'e1' } }),
    ]);
    const { client, calls } = fakeClient();

    const res = await drainRetryQueue(store, client, NOW);

    expect(res.succeeded).toBe(2);
    expect(calls.map((c) => c.args[0])).toEqual(['events', 'guests']);
    expect(state.active).toHaveLength(0);
  });

  test('HITO 43: drena providers por depends_on dentro de la misma tabla', async () => {
    const { store, state } = fakeStore([
      rec({ id: 'q1', table: 'providers', payload: { id: 'p2', depends_on: 'p1' } }),
      rec({ id: 'q2', table: 'providers', payload: { id: 'p1' } }),
    ]);
    const { client, calls } = fakeClient();

    const res = await drainRetryQueue(store, client, NOW);

    expect(res.succeeded).toBe(2);
    expect(calls.map((c) => c.args[1].id)).toEqual(['p1', 'p2']);
    expect(state.active).toHaveLength(0);
  });
});
