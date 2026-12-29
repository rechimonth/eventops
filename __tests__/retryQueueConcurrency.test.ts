import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  asyncStorageRetryStore,
  deadLetterCount,
  enqueueFailed,
  loadDeadLetters,
  pendingCount,
  requeueDeadLetters,
} from '../src/sync/RetryQueue';
import { drainRetryQueue, type RetryClient, type RetryRecord } from '../src/sync/retryDrain';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 98: la cola de reintentos es un read-modify-write sobre AsyncStorage
// (`load()` -> mutar -> `save()`). Dos operaciones que se cruzan leen la MISMA
// lista base y la segunda escritura pisa a la primera: se pierde un cambio
// offline en silencio, justo lo que la cola promete no perder.
//
// Escenarios reales: el drenaje periódico (60 s) contra "Reintentar" de la
// cuarentena, o dos fallos de push encolados casi a la vez. Todas las
// mutaciones tienen que serializarse.

const QUEUE_KEY = '@eventops/retry-queue';
const DEAD_KEY = '@eventops/retry-dead-letter';

function rec(id: string, over: Partial<RetryRecord> = {}): RetryRecord {
  return {
    id,
    table: 'guests',
    op: 'upsert',
    payload: { id },
    attempts: 0,
    nextRetryAt: 0,
    queuedAt: 1_000,
    ...over,
  };
}

async function storedQueue(): Promise<RetryRecord[]> {
  return JSON.parse((await AsyncStorage.getItem(QUEUE_KEY)) ?? '[]');
}

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.restoreAllMocks();
});

test('dos encolados concurrentes de filas distintas no se pierden', async () => {
  await Promise.all([
    enqueueFailed(rec('guests:a:1000', { payload: { id: 'a' } })),
    enqueueFailed(rec('guests:b:1000', { payload: { id: 'b' } })),
  ]);

  const ids = (await storedQueue()).map((r) => r.payload.id).sort();
  expect(ids).toEqual(['a', 'b']);
  expect(await pendingCount()).toBe(2);
});

test('un encolado concurrente con un drenaje no borra lo recién encolado', async () => {
  // Una fila vencida que el drenaje va a resolver con éxito.
  await enqueueFailed(rec('guests:old:1', { payload: { id: 'old' }, nextRetryAt: 0 }));

  const client: RetryClient = {
    upsert: async () => ({ error: null }),
    softDelete: async () => ({ error: null }),
  };

  // El drenaje y un encolado nuevo arrancan a la vez.
  await Promise.all([
    drainRetryQueue(asyncStorageRetryStore, client),
    enqueueFailed(rec('guests:new:2', { payload: { id: 'new' } })),
  ]);

  const ids = (await storedQueue()).map((r) => r.payload.id);
  // `old` subió y se fue; `new` no puede desaparecer por la escritura del drenaje.
  expect(ids).toEqual(['new']);
});

test('requeue de cuarentena concurrente con un encolado conserva ambos', async () => {
  // Un registro en cuarentena (dead-letter).
  await asyncStorageRetryStore.deadLetter(rec('guests:dead:1', { payload: { id: 'dead' } }));
  expect(await deadLetterCount()).toBe(1);

  await Promise.all([
    requeueDeadLetters(),
    enqueueFailed(rec('guests:live:2', { payload: { id: 'live' } })),
  ]);

  const ids = (await storedQueue()).map((r) => r.payload.id).sort();
  expect(ids).toEqual(['dead', 'live']);
  expect(await deadLetterCount()).toBe(0);
});

test('un fallo de escritura no deja la cola bloqueada', async () => {
  // Primera escritura de la cola falla; la siguiente debe poder correr igual.
  const spy = jest.spyOn(AsyncStorage, 'setItem');
  spy.mockRejectedValueOnce(new Error('disco lleno'));

  await expect(enqueueFailed(rec('guests:x:1', { payload: { id: 'x' } }))).rejects.toThrow(
    'disco lleno',
  );

  await expect(
    enqueueFailed(rec('guests:y:2', { payload: { id: 'y' } })),
  ).resolves.toBeDefined();

  const ids = (await storedQueue()).map((r) => r.payload.id);
  expect(ids).toEqual(['y']);
});
