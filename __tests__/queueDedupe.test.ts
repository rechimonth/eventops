import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  dedupeRecords,
  recordTimeOf,
  rowKeyOf,
} from '../src/sync/queueDedupe';
import {
  drainRetryQueue,
  type RetryClient,
  type RetryRecord,
} from '../src/sync/retryDrain';
import {
  asyncStorageRetryStore,
  compactQueue,
  deadLetterCount,
  enqueueFailed,
  loadDeadLetters,
  pendingCount,
  requeueDeadLetters as requeueStored,
} from '../src/sync/RetryQueue';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 28: la cola acumulaba una entrada por cada fallo de la misma fila
// (`tabla:fila:timestamp` cambia en cada encolado). Queda una sola, con el
// payload más nuevo y la operación más nueva.

const QUEUE_KEY = '@eventops/retry-queue';
const DEAD_KEY = '@eventops/retry-dead-letter';
const NOW = 5_000_000;

function rec(over: Partial<RetryRecord> = {}): RetryRecord {
  return {
    id: 'guests:row-1:1000',
    table: 'guests',
    op: 'upsert',
    payload: { id: 'row-1', full_name: 'Ana' },
    attempts: 0,
    nextRetryAt: NOW - 1,
    queuedAt: 1000,
    ...over,
  };
}

describe('queueDedupe (lógica pura)', () => {
  test('clave de fila = tabla + payload.id, no el id de entrada', () => {
    expect(rowKeyOf(rec())).toBe('guests::row-1');
    expect(rowKeyOf(rec({ id: 'guests:row-1:9999' }))).toBe('guests::row-1');
    expect(rowKeyOf(rec({ table: 'events' }))).toBe('events::row-1');
  });

  test('sin payload.id cae al id de entrada (no colapsa filas desconocidas)', () => {
    const a = rec({ id: 'x', payload: {} });
    const b = rec({ id: 'y', payload: {} });
    expect(rowKeyOf(a)).not.toBe(rowKeyOf(b));
  });

  test('dos upserts de la misma fila dejan el payload más nuevo', () => {
    const older = rec({ id: 'guests:row-1:1000', payload: { id: 'row-1', n: 1 } });
    const newer = rec({
      id: 'guests:row-1:2000',
      payload: { id: 'row-1', n: 2 },
      queuedAt: 2000,
    });

    const { records, removed } = dedupeRecords([older, newer]);

    expect(records).toEqual([newer]);
    expect(removed).toEqual([older.id]);
  });

  test('filas distintas se conservan todas, en su orden', () => {
    const a = rec({ id: 'guests:row-1:1', payload: { id: 'row-1' } });
    const b = rec({ id: 'guests:row-2:2', payload: { id: 'row-2' } });
    const c = rec({ id: 'events:e-1:3', table: 'events', payload: { id: 'e-1' } });

    const { records, removed } = dedupeRecords([a, b, c]);

    expect(records.map((r) => r.id)).toEqual([a.id, b.id, c.id]);
    expect(removed).toEqual([]);
  });

  test('un soft-delete posterior manda sobre el upsert de la misma fila', () => {
    const upsert = rec({ id: 'guests:row-1:1000' });
    const del = rec({
      id: 'guests:row-1:del:2000',
      op: 'soft-delete',
      payload: { id: 'row-1' },
      queuedAt: 2000,
    });

    const { records } = dedupeRecords([upsert, del]);

    expect(records).toHaveLength(1);
    expect(records[0].op).toBe('soft-delete');
  });

  test('un upsert posterior resucita la fila y descarta el soft-delete', () => {
    const del = rec({
      id: 'guests:row-1:del:1000',
      op: 'soft-delete',
      payload: { id: 'row-1' },
      queuedAt: 1000,
    });
    const upsert = rec({ id: 'guests:row-1:2000', queuedAt: 2000 });

    const { records } = dedupeRecords([del, upsert]);

    expect(records).toHaveLength(1);
    expect(records[0].op).toBe('upsert');
  });

  test('entradas heredadas sin queuedAt usan el timestamp del id', () => {
    const older = rec({
      id: 'guests:row-1:1700000000000',
      payload: { id: 'row-1', n: 1 },
      queuedAt: undefined,
    });
    const newer = rec({
      id: 'guests:row-1:del:1700000005000',
      op: 'soft-delete',
      payload: { id: 'row-1' },
      queuedAt: undefined,
    });

    expect(recordTimeOf(older)).toBe(1700000000000);
    expect(recordTimeOf(newer)).toBe(1700000005000);
    expect(dedupeRecords([older, newer]).records[0].op).toBe('soft-delete');
  });

  test('a igual timestamp gana la entrada posterior en la lista', () => {
    const first = rec({ id: 'guests:row-1:1000', payload: { id: 'row-1', n: 1 } });
    const second = rec({ id: 'guests:row-1:1000', payload: { id: 'row-1', n: 2 } });

    const { records } = dedupeRecords([first, second]);

    expect(records).toHaveLength(1);
    expect(records[0].payload.n).toBe(2);
  });
});

describe('cola persistida (AsyncStorage)', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  test('encolar dos fallos de la misma fila deja una sola entrada con el payload nuevo', async () => {
    await enqueueFailed(rec({ id: 'guests:row-1:1000', queuedAt: 1000 }));
    const size = await enqueueFailed(
      rec({
        id: 'guests:row-1:2000',
        queuedAt: 2000,
        payload: { id: 'row-1', full_name: 'Ana María' },
      }),
    );

    expect(size).toBe(1);
    expect(await pendingCount()).toBe(1);
    const due = await asyncStorageRetryStore.due(NOW);
    expect(due).toHaveLength(1);
    expect(due[0].id).toBe('guests:row-1:2000');
    expect(due[0].payload.full_name).toBe('Ana María');
  });

  test('filas distintas no se colapsan', async () => {
    await enqueueFailed(rec({ id: 'guests:row-1:1', payload: { id: 'row-1' } }));
    await enqueueFailed(rec({ id: 'guests:row-2:2', payload: { id: 'row-2' } }));
    await enqueueFailed(
      rec({ id: 'events:e-1:3', table: 'events', payload: { id: 'e-1' } }),
    );

    expect(await pendingCount()).toBe(3);
  });

  test('la cuarentena también queda una sola vez por fila', async () => {
    await asyncStorageRetryStore.deadLetter(
      rec({ id: 'guests:row-1:1000', queuedAt: 1000 }),
    );
    await asyncStorageRetryStore.deadLetter(
      rec({ id: 'guests:row-1:2000', queuedAt: 2000 }),
    );

    expect(await deadLetterCount()).toBe(1);
    expect((await loadDeadLetters())[0].id).toBe('guests:row-1:2000');
  });

  test('compactQueue repara una cola heredada con entradas repetidas', async () => {
    const legacy = [
      rec({
        id: 'guests:row-1:1000',
        payload: { id: 'row-1', n: 1 },
        queuedAt: undefined,
      }),
      rec({ id: 'guests:row-2:1500', payload: { id: 'row-2' }, queuedAt: undefined }),
      rec({
        id: 'guests:row-1:2000',
        payload: { id: 'row-1', n: 2 },
        queuedAt: undefined,
      }),
    ];
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(legacy));

    expect(await compactQueue()).toEqual({ removed: 1 });
    expect(await pendingCount()).toBe(2);

    const due = await asyncStorageRetryStore.due(NOW);
    expect(due.map((r) => r.id)).toEqual(['guests:row-2:1500', 'guests:row-1:2000']);

    // Segunda pasada: ya está compacta.
    expect(await compactQueue()).toEqual({ removed: 0 });
  });

  test('el drenaje real hace una sola subida por fila tras compactar', async () => {
    const legacy = [
      rec({
        id: 'guests:row-1:1000',
        payload: { id: 'row-1', n: 1 },
        queuedAt: undefined,
      }),
      rec({
        id: 'guests:row-1:2000',
        payload: { id: 'row-1', n: 2 },
        queuedAt: undefined,
      }),
    ];
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(legacy));

    const upserts: unknown[] = [];
    const client: RetryClient = {
      upsert: async (_table, row) => {
        upserts.push(row);
        return { error: null };
      },
      softDelete: async () => ({ error: null }),
    };

    await compactQueue();
    const result = await drainRetryQueue(asyncStorageRetryStore, client, NOW);

    expect(result.attempted).toBe(1);
    expect(upserts).toEqual([{ id: 'row-1', n: 2 }]);
    expect(await pendingCount()).toBe(0);
  });

  test('reintentar una cuarentena más nueva reemplaza la entrada activa de esa fila', async () => {
    await enqueueFailed(
      rec({ id: 'guests:row-1:1000', queuedAt: 1000, payload: { id: 'row-1', n: 1 } }),
    );
    await AsyncStorage.setItem(
      DEAD_KEY,
      JSON.stringify([
        rec({ id: 'guests:row-1:2000', queuedAt: 2000, payload: { id: 'row-1', n: 2 } }),
      ]),
    );

    const summary = await requeueStored(undefined, NOW);

    expect(summary).toEqual({ requeued: 1, skipped: 0 });
    expect(await pendingCount()).toBe(1);
    const due = await asyncStorageRetryStore.due(NOW);
    expect(due[0].payload.n).toBe(2);
  });

  test('omite la cuarentena si la fila activa ya tiene un payload más nuevo', async () => {
    await enqueueFailed(rec({ id: 'guests:row-1:2000', queuedAt: 2000 }));
    await AsyncStorage.setItem(
      DEAD_KEY,
      JSON.stringify([rec({ id: 'guests:row-1:1000', queuedAt: 1000, attempts: 16 })]),
    );

    const summary = await requeueStored(undefined, NOW);

    expect(summary).toEqual({ requeued: 0, skipped: 1 });
    expect(await pendingCount()).toBe(1);
    expect((await loadDeadLetters()).map((r) => r.id)).toEqual(['guests:row-1:1000']);
  });
});
