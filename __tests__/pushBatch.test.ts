import {
  chunk,
  DELETE_BATCH_SIZE,
  PUSH_BATCH_SIZE,
  pushRowsBatched,
  softDeleteRowsBatched,
  toRemoteRows,
  uniqueIds,
  type PushBatchClient,
  type SoftDeleteClient,
  type SoftDeletePatch,
} from '../src/sync/pushBatch';
import type { RawRow } from '../src/sync/mapping';

const T0 = Date.parse('2024-01-01T00:00:00.000Z');
const NOW = '2024-02-01T00:00:00.000Z';

function localGuest(i: number, overrides: RawRow = {}): RawRow {
  return {
    id: `g-${i}`,
    event_id: 'ev-1',
    full_name: `Guest ${i}`,
    rsvp_status: 'pending',
    is_deleted: false,
    last_write_at: T0,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
}

function localEvent(i: number, overrides: RawRow = {}): RawRow {
  return {
    id: `ev-${i}`,
    name: `Event ${i}`,
    event_date: T0,
    mode: 'zen',
    guest_count: 0,
    is_deleted: false,
    last_write_at: T0,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
}

function fakeClient(failAt?: number, error: unknown = { message: 'network request failed' }) {
  const calls: RawRow[][] = [];
  const client: PushBatchClient = {
    async upsert(_table, rows) {
      calls.push(rows);
      if (failAt !== undefined && calls.length === failAt) return { error };
      return { error: null };
    },
  };
  return { client, calls };
}

describe('chunk', () => {
  test('parte en trozos del tamaño pedido', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  test('lista vacía no produce lotes', () => {
    expect(chunk([], 10)).toEqual([]);
  });

  test('múltiplo exacto no agrega un lote vacío', () => {
    expect(chunk([1, 2, 3, 4], 2)).toEqual([[1, 2], [3, 4]]);
  });

  test('tamaño inválido falla explícitamente', () => {
    expect(() => chunk([1], 0)).toThrow(/invalid batch size/);
    expect(() => chunk([1], -1)).toThrow(/invalid batch size/);
  });
});

describe('toRemoteRows', () => {
  test('sella updated_at con el reloj del push y preserva last_write_at', () => {
    const [row] = toRemoteRows('guests', [localGuest(1)], { now: NOW, writer: 'u1' });
    expect(row.updated_at).toBe(NOW);
    expect(row.last_write_at).toBe('2024-01-01T00:00:00.000Z');
    expect(row.last_writer).toBe('u1');
    expect(row.is_deleted).toBe(false);
  });

  test('events sin owner_id toma el usuario autenticado', () => {
    const [row] = toRemoteRows('events', [localEvent(1)], { now: NOW, userId: 'u1' });
    expect(row.owner_id).toBe('u1');
  });

  test('events con owner_id no lo sobreescribe', () => {
    const [row] = toRemoteRows('events', [localEvent(1, { owner_id: 'other' })], {
      now: NOW,
      userId: 'u1',
    });
    expect(row.owner_id).toBe('other');
  });
});

describe('pushRowsBatched', () => {
  test('usa PUSH_BATCH_SIZE por defecto y agrupa las filas', async () => {
    expect(PUSH_BATCH_SIZE).toBe(500);
    const total = PUSH_BATCH_SIZE * 2 + 1;
    const { client, calls } = fakeClient();
    const result = await pushRowsBatched(
      client,
      'guests',
      Array.from({ length: total }, (_, i) => localGuest(i)),
      { now: NOW, writer: 'u1' },
    );

    expect(result).toEqual({ pushed: total, requests: 3, rejected: 0 });
    expect(calls.map((b) => b.length)).toEqual([500, 500, 1]);
  });

  test('respeta un batchSize explícito', async () => {
    const { client, calls } = fakeClient();
    const result = await pushRowsBatched(
      client,
      'guests',
      Array.from({ length: 5 }, (_, i) => localGuest(i)),
      { now: NOW, batchSize: 2 },
    );

    expect(result).toEqual({ pushed: 5, requests: 3, rejected: 0 });
    expect(calls.map((b) => b.length)).toEqual([2, 2, 1]);
  });

  test('sin filas no hace ningún request', async () => {
    const { client, calls } = fakeClient();
    const result = await pushRowsBatched(client, 'guests', [], { now: NOW });
    expect(result).toEqual({ pushed: 0, requests: 0, rejected: 0 });
    expect(calls).toHaveLength(0);
  });

  test('un fallo reintentable encola solo el lote fallido y aborta', async () => {
    const { client, calls } = fakeClient(2);
    const enqueued: RawRow[][] = [];

    await expect(
      pushRowsBatched(
        client,
        'guests',
        Array.from({ length: 1200 }, (_, i) => localGuest(i)),
        {
          now: NOW,
          onRetriableFailure: async (_table, rows) => {
            enqueued.push(rows);
          },
        },
      ),
    ).rejects.toBeTruthy();

    expect(calls).toHaveLength(2);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toHaveLength(500);
    // El lote encolado es el segundo (ids 500..999), no el primero.
    expect(enqueued[0][0].id).toBe('g-500');
    expect(enqueued[0][499].id).toBe('g-999');
  });

  test('un fallo no reintentable (RLS) no encola y se reporta como rechazado', async () => {
    const rlsError = { code: '42501', message: 'new row violates row-level security policy' };
    const { client } = fakeClient(1, rlsError);
    const enqueued: RawRow[][] = [];
    const rejected: Array<{ id: unknown; error: unknown }> = [];

    const result = await pushRowsBatched(client, 'guests', [localGuest(1)], {
      now: NOW,
      onRetriableFailure: async (_table, rows) => {
        enqueued.push(rows);
      },
      onRejected: (_table, row, error) => void rejected.push({ id: row.id, error }),
    });

    expect(enqueued).toHaveLength(0);
    expect(result).toMatchObject({ pushed: 0, rejected: 1 });
    expect(rejected).toEqual([{ id: 'g-1', error: rlsError }]);
  });
});

function fakeSoftDeleteClient(failAt?: number, error: unknown = { message: 'network request failed' }) {
  const calls: { ids: string[]; patch: SoftDeletePatch }[] = [];
  const client: SoftDeleteClient = {
    async softDelete(_table, ids, patch) {
      calls.push({ ids, patch });
      if (failAt !== undefined && calls.length === failAt) return { error };
      return { error: null };
    },
  };
  return { client, calls };
}

describe('uniqueIds', () => {
  test('quita duplicados preservando el orden de aparición', () => {
    expect(uniqueIds(['a', 'b', 'a', 'c', 'b'])).toEqual(['a', 'b', 'c']);
  });

  test('descarta ids vacíos y no string', () => {
    expect(uniqueIds(['a', '', 'b', null as unknown as string])).toEqual(['a', 'b']);
  });
});

describe('softDeleteRowsBatched', () => {
  test('usa DELETE_BATCH_SIZE por defecto y agrupa los ids', async () => {
    expect(DELETE_BATCH_SIZE).toBe(100);
    const total = DELETE_BATCH_SIZE * 2 + 5;
    const ids = Array.from({ length: total }, (_, i) => `g-${i}`);
    const { client, calls } = fakeSoftDeleteClient();

    const result = await softDeleteRowsBatched(client, 'guests', ids, { now: NOW });

    expect(result).toEqual({ deleted: total, requests: 3, rejected: 0 });
    expect(calls.map((c) => c.ids.length)).toEqual([100, 100, 5]);
    expect(calls[0].ids[0]).toBe('g-0');
    expect(calls[2].ids[4]).toBe(`g-${total - 1}`);
  });

  test('el patch marca is_deleted y sella ambos timestamps con el reloj', async () => {
    const { client, calls } = fakeSoftDeleteClient();
    await softDeleteRowsBatched(client, 'guests', ['g-1'], { now: NOW });
    expect(calls[0].patch).toEqual({
      is_deleted: true,
      updated_at: NOW,
      last_write_at: NOW,
    });
  });

  test('respeta un batchSize explícito', async () => {
    const { client, calls } = fakeSoftDeleteClient();
    const result = await softDeleteRowsBatched(client, 'guests', ['a', 'b', 'c', 'd', 'e'], {
      now: NOW,
      batchSize: 2,
    });
    expect(result).toEqual({ deleted: 5, requests: 3, rejected: 0 });
    expect(calls.map((c) => c.ids.length)).toEqual([2, 2, 1]);
  });

  test('sin ids no hace ningún request', async () => {
    const { client, calls } = fakeSoftDeleteClient();
    const result = await softDeleteRowsBatched(client, 'guests', [], { now: NOW });
    expect(result).toEqual({ deleted: 0, requests: 0, rejected: 0 });
    expect(calls).toHaveLength(0);
  });

  test('deduplica antes de pedir: ids repetidos no inflan los requests', async () => {
    const { client, calls } = fakeSoftDeleteClient();
    const result = await softDeleteRowsBatched(
      client,
      'guests',
      ['a', 'a', 'b', 'b', 'b'],
      { now: NOW },
    );
    expect(result).toEqual({ deleted: 2, requests: 1, rejected: 0 });
    expect(calls[0].ids).toEqual(['a', 'b']);
  });

  test('un fallo reintentable encola solo el lote fallido y aborta', async () => {
    const { client, calls } = fakeSoftDeleteClient(2);
    const enqueued: string[][] = [];
    const ids = Array.from({ length: 250 }, (_, i) => `g-${i}`);

    await expect(
      softDeleteRowsBatched(client, 'guests', ids, {
        now: NOW,
        onRetriableFailure: async (_table, batch) => {
          enqueued.push(batch);
        },
      }),
    ).rejects.toBeTruthy();

    expect(calls).toHaveLength(2);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toHaveLength(100);
    expect(enqueued[0][0]).toBe('g-100');
    expect(enqueued[0][99]).toBe('g-199');
  });

  test('un fallo no reintentable (RLS) no encola y se reporta como rechazado', async () => {
    const rlsError = { code: '42501', message: 'new row violates row-level security policy' };
    const { client } = fakeSoftDeleteClient(1, rlsError);
    const enqueued: string[][] = [];
    const rejected: Array<{ id: string; error: unknown }> = [];

    const result = await softDeleteRowsBatched(client, 'guests', ['g-1'], {
      now: NOW,
      onRetriableFailure: async (_table, batch) => {
        enqueued.push(batch);
      },
      onRejected: (_table, id, error) => void rejected.push({ id, error }),
    });

    expect(enqueued).toHaveLength(0);
    expect(result).toMatchObject({ deleted: 0, rejected: 1 });
    expect(rejected).toEqual([{ id: 'g-1', error: rlsError }]);
  });
});
