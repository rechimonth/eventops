import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  discardDeadLetters,
  requeueDeadLetters,
} from '../src/sync/deadLetter';
import {
  drainRetryQueue,
  type RetryClient,
  type RetryRecord,
  type RetryStore,
} from '../src/sync/retryDrain';
import { MAX_ATTEMPTS } from '../src/sync/backoff';
import {
  asyncStorageRetryStore,
  deadLetterCount,
  discardDeadLetter,
  enqueueFailed,
  loadDeadLetters,
  pendingCount,
  requeueDeadLetters as requeueStored,
} from '../src/sync/RetryQueue';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 27: la cuarentena tiene que poder recuperarse. Estos tests cubren la
// lógica pura, su efecto real en el drenaje y la persistencia en AsyncStorage.

const NOW = 5_000_000;

function rec(over: Partial<RetryRecord> = {}): RetryRecord {
  const id = over.id ?? 'q1';
  return {
    id,
    table: 'guests',
    op: 'upsert',
    payload: { id: `row-${id}`, full_name: 'Ana' },
    attempts: 0,
    nextRetryAt: NOW - 1,
    ...over,
  };
}

function deadRec(id: string, over: Partial<RetryRecord> = {}): RetryRecord {
  return rec({ id, attempts: MAX_ATTEMPTS, nextRetryAt: NOW - 1, ...over });
}

describe('requeueDeadLetters (lógica pura)', () => {
  test('devuelve toda la cuarentena con intentos a cero y lista para drenar', () => {
    const dead = [deadRec('a'), deadRec('b')];
    const result = requeueDeadLetters(dead, [], NOW);

    expect(result.requeued).toEqual(['a', 'b']);
    expect(result.dead).toEqual([]);
    expect(result.active).toHaveLength(2);
    for (const r of result.active) {
      expect(r.attempts).toBe(0);
      expect(r.nextRetryAt).toBe(NOW);
    }
  });

  test('reintenta solo los ids pedidos y conserva el resto en cuarentena', () => {
    const dead = [deadRec('a'), deadRec('b'), deadRec('c')];
    const result = requeueDeadLetters(dead, [], NOW, ['b']);

    expect(result.requeued).toEqual(['b']);
    expect(result.dead.map((r) => r.id)).toEqual(['a', 'c']);
    expect(result.active.map((r) => r.id)).toEqual(['b']);
  });

  test('no duplica un registro que ya está en la cola activa', () => {
    const active = [rec({ id: 'a', attempts: 3 })];
    const result = requeueDeadLetters([deadRec('a'), deadRec('b')], active, NOW);

    expect(result.requeued).toEqual(['b']);
    expect(result.skipped).toEqual(['a']);
    expect(result.active.map((r) => r.id)).toEqual(['a', 'b']);
    // El registro activo conserva sus intentos: no se pisó con el de cuarentena.
    expect(result.active[0].attempts).toBe(3);
    expect(result.dead.map((r) => r.id)).toEqual(['a']);
  });

  test('un id inexistente no hace nada ni falla', () => {
    const result = requeueDeadLetters([deadRec('a')], [], NOW, ['zzz']);

    expect(result.requeued).toEqual([]);
    expect(result.dead.map((r) => r.id)).toEqual(['a']);
    expect(result.active).toEqual([]);
  });

  test('el payload se preserva intacto al reintentar', () => {
    const payload = { id: 'row-9', full_name: 'Beto', rsvp_status: 'confirmed' };
    const result = requeueDeadLetters(
      [deadRec('a', { payload, op: 'soft-delete' })],
      [],
      NOW,
    );

    expect(result.active[0].payload).toEqual(payload);
    expect(result.active[0].op).toBe('soft-delete');
    expect(result.active[0].table).toBe('guests');
  });
});

describe('requeue → drenaje real', () => {
  function storeFor(active: RetryRecord[], dead: RetryRecord[]) {
    const state = { active: [...active], dead: [...dead] };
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

  function okClient(): { client: RetryClient; calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      client: {
        upsert: async (table, row) => {
          calls.push(`upsert:${table}:${row.id}`);
          return { error: null };
        },
        softDelete: async (table, id) => {
          calls.push(`soft-delete:${table}:${id}`);
          return { error: null };
        },
      },
    };
  }

  test('un registro en cuarentena no se drena hasta reintentarlo', async () => {
    const { store } = storeFor([], [deadRec('a')]);
    const { client, calls } = okClient();

    const before = await drainRetryQueue(store, client, NOW);
    expect(before.attempted).toBe(0);
    expect(calls).toEqual([]);
  });

  test('tras reintentar, el siguiente drenaje lo sube y sale de la cola', async () => {
    const requeued = requeueDeadLetters([deadRec('a')], [], NOW);
    const { store, state } = storeFor(requeued.active, requeued.dead);
    const { client, calls } = okClient();

    const result = await drainRetryQueue(store, client, NOW);

    expect(result.attempted).toBe(1);
    expect(result.succeeded).toBe(1);
    expect(calls).toEqual(['upsert:guests:row-a']);
    expect(state.active).toEqual([]);
    expect(state.dead).toEqual([]);
  });

  test('si vuelve a fallar, se reprograma con un intento real (no vuelve directo a cuarentena)', async () => {
    const requeued = requeueDeadLetters([deadRec('a')], [], NOW);
    const { store, state } = storeFor(requeued.active, requeued.dead);
    const client: RetryClient = {
      upsert: async () => ({ error: new Error('network') }),
      softDelete: async () => ({ error: new Error('network') }),
    };

    const result = await drainRetryQueue(store, client, NOW);

    expect(result.rescheduled).toBe(1);
    expect(result.deadLettered).toBe(0);
    expect(state.active[0].attempts).toBe(1);
    expect(state.active[0].nextRetryAt).toBeGreaterThan(NOW);
    expect(state.dead).toEqual([]);
  });
});

describe('discardDeadLetters (lógica pura)', () => {
  test('descarta solo los ids indicados', () => {
    const result = discardDeadLetters([deadRec('a'), deadRec('b')], ['a']);

    expect(result.discarded).toEqual(['a']);
    expect(result.dead.map((r) => r.id)).toEqual(['b']);
  });

  test('sin ids no descarta nada', () => {
    const dead = [deadRec('a')];
    const result = discardDeadLetters(dead, []);

    expect(result.discarded).toEqual([]);
    expect(result.dead).toBe(dead);
  });
});

describe('persistencia en AsyncStorage', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  const seedDead = async (records: RetryRecord[]) => {
    for (const r of records) {
      await enqueueFailed(r);
      await asyncStorageRetryStore.deadLetter(r);
    }
  };

  test('reintentar mueve el registro de la cuarentena a la cola activa', async () => {
    await seedDead([deadRec('a')]);
    expect(await deadLetterCount()).toBe(1);
    expect(await pendingCount()).toBe(0);

    const summary = await requeueStored(undefined, NOW);

    expect(summary).toEqual({ requeued: 1, skipped: 0 });
    expect(await deadLetterCount()).toBe(0);
    expect(await pendingCount()).toBe(1);

    const due = await asyncStorageRetryStore.due(NOW);
    expect(due).toHaveLength(1);
    expect(due[0].id).toBe('a');
    expect(due[0].attempts).toBe(0);
    expect(due[0].nextRetryAt).toBe(NOW);
  });

  test('reintentar un id puntual deja el resto en cuarentena', async () => {
    await seedDead([deadRec('a'), deadRec('b')]);

    const summary = await requeueStored(['b'], NOW);

    expect(summary.requeued).toBe(1);
    expect(await deadLetterCount()).toBe(1);
    expect((await loadDeadLetters()).map((r: RetryRecord) => r.id)).toEqual(['a']);
    expect((await asyncStorageRetryStore.due(NOW)).map((r) => r.id)).toEqual(['b']);
  });

  test('no duplica si el registro ya está en la cola activa', async () => {
    await seedDead([deadRec('a')]);
    await enqueueFailed(rec({ id: 'a', attempts: 2 }));

    const summary = await requeueStored(undefined, NOW);

    expect(summary).toEqual({ requeued: 0, skipped: 1 });
    expect(await pendingCount()).toBe(1);
    const due = await asyncStorageRetryStore.due(NOW);
    expect(due).toHaveLength(1);
    expect(due[0].attempts).toBe(2);
  });

  test('descartar quita un solo registro y reporta si existía', async () => {
    await seedDead([deadRec('a'), deadRec('b')]);

    expect(await discardDeadLetter('a')).toBe(true);
    expect(await discardDeadLetter('nope')).toBe(false);
    expect((await loadDeadLetters()).map((r: RetryRecord) => r.id)).toEqual(['b']);
  });
});
