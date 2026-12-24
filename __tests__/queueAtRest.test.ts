import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createFieldCipher,
  isSealed,
  resetFieldCrypto,
  setFieldCipher,
} from '../src/db/fieldCrypto';
import { SEALED_PAYLOAD_KEY, openPayload, sealPayload } from '../src/sync/queueCrypto';
import {
  RETRY_DEAD_KEY,
  RETRY_QUEUE_KEY,
  asyncStorageRetryStore,
  enqueueFailed,
  loadDeadLetters,
  pendingCount,
  requeueDeadLetters,
} from '../src/sync/RetryQueue';
import { drainRetryQueue, type RetryClient, type RetryRecord } from '../src/sync/retryDrain';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 55: la cola de salida guardaba la fila COMPLETA en AsyncStorage, así que
// un push fallido dejaba nombre, teléfono y dieta de invitados en texto plano en
// el disco aunque WatermelonDB ya estuviera cifrado (HITO 54). Estos tests
// verifican el borde real de AsyncStorage, no una función aislada:
//   1. Con llave, la PII no aparece en el valor guardado (cola y cuarentena).
//   2. El drenaje sigue trabajando con el payload en claro (ida y vuelta).
//   3. Una cola heredada en claro se sigue leyendo (compatibilidad).
//   4. Sin llave / con otra llave se falla cerrado: no se sube nada y el
//      registro se conserva cifrado en cuarentena, reutilizable al volver la llave.
//   5. El sobre está atado a la tabla: un payload de `guests` no se abre como
//      `events`.

const NOW = 5_000_000;
const KEY_A = new Uint8Array(32).fill(0x11);
const KEY_B = new Uint8Array(32).fill(0x22);

const deterministicRandom = (length: number) => new Uint8Array(length).fill(0x5a);

function installKey(key: Uint8Array) {
  setFieldCipher(createFieldCipher(key, deterministicRandom));
}

function guestRec(over: Partial<RetryRecord> = {}): RetryRecord {
  const id = over.id ?? 'guests:g1:1';
  return {
    id,
    table: 'guests',
    op: 'upsert',
    payload: {
      id: 'g1',
      event_id: 'e1',
      full_name: 'Ana Pérez',
      phone: '+5491155550000',
      dietary: 'celíaca',
    },
    attempts: 0,
    nextRetryAt: NOW - 1,
    ...over,
  };
}

function fakeClient(): RetryClient & {
  upsert: jest.Mock;
  softDelete: jest.Mock;
} {
  return {
    upsert: jest.fn(async () => ({ error: null })),
    softDelete: jest.fn(async () => ({ error: null })),
  };
}

async function rawQueue(): Promise<string> {
  return (await AsyncStorage.getItem(RETRY_QUEUE_KEY)) ?? '';
}

async function rawDead(): Promise<string> {
  return (await AsyncStorage.getItem(RETRY_DEAD_KEY)) ?? '';
}

function assertNoPii(text: string) {
  expect(text).not.toContain('Ana');
  expect(text).not.toContain('+5491155550000');
  expect(text).not.toContain('celíaca');
}

beforeEach(async () => {
  await AsyncStorage.clear();
  resetFieldCrypto();
});

afterEach(() => {
  resetFieldCrypto();
});

describe('queueCrypto', () => {
  test('sin llave el sellado es identidad y no rompe la cola', () => {
    const payload = { id: 'g1', full_name: 'Ana' };
    expect(sealPayload('guests', payload)).toBe(payload);
  });

  test('con llave produce un sobre y es idempotente', () => {
    installKey(KEY_A);
    const once = sealPayload('guests', { id: 'g1', full_name: 'Ana' });
    expect(isSealed((once as any)[SEALED_PAYLOAD_KEY])).toBe(true);
    expect(sealPayload('guests', once)).toBe(once);
  });

  test('abre lo que selló y devuelve el objeto original', () => {
    installKey(KEY_A);
    const payload = { id: 'g1', full_name: 'Ana', tags: ['x'] };
    const sealed = sealPayload('guests', payload);
    expect(openPayload('guests', sealed)).toEqual({ payload, locked: false });
  });

  test('el sobre está atado a la tabla (AAD)', () => {
    installKey(KEY_A);
    const sealed = sealPayload('guests', { id: 'g1' });
    const reopened = openPayload('events', sealed);
    expect(reopened.locked).toBe(true);
    expect(reopened.error?.code).toBe('AUTH');
  });
});

describe('cola de reintentos en reposo', () => {
  test('sin llave la cola sigue guardándose en claro (mocks/web)', async () => {
    await enqueueFailed(guestRec());
    expect(await rawQueue()).toContain('Ana Pérez');
  });

  test('con llave la PII no está en el valor guardado', async () => {
    installKey(KEY_A);
    await enqueueFailed(guestRec());

    const stored = await rawQueue();
    assertNoPii(stored);
    expect(stored).toContain('enc1.');
    expect(stored).toContain(SEALED_PAYLOAD_KEY);
    // La metadata (tabla, op, id de entrada) sigue visible: no es PII.
    expect(stored).toContain('guests');
  });

  test('el drenaje ve el payload en claro (ida y vuelta por disco)', async () => {
    installKey(KEY_A);
    await enqueueFailed(guestRec());

    const due = await asyncStorageRetryStore.due(NOW);
    expect(due).toHaveLength(1);
    expect(due[0].payload).toMatchObject({
      id: 'g1',
      full_name: 'Ana Pérez',
      phone: '+5491155550000',
    });
    expect(due[0].payloadLocked).toBeUndefined();
  });

  test('el drenaje sube el texto plano, nunca el sobre', async () => {
    installKey(KEY_A);
    await enqueueFailed(guestRec());
    const client = fakeClient();

    const result = await drainRetryQueue(asyncStorageRetryStore, client, NOW);

    expect(result).toMatchObject({ succeeded: 1, locked: 0, deadLettered: 0 });
    expect(client.upsert).toHaveBeenCalledTimes(1);
    const [, row] = client.upsert.mock.calls[0];
    expect(row.full_name).toBe('Ana Pérez');
    expect(JSON.stringify(row)).not.toContain('enc1.');
    expect(await pendingCount()).toBe(0);
  });

  test('la cuarentena también queda sellada y se lee en claro', async () => {
    installKey(KEY_A);
    await asyncStorageRetryStore.deadLetter(guestRec());

    const stored = await rawDead();
    assertNoPii(stored);
    expect(stored).toContain('enc1.');

    const dead = await loadDeadLetters();
    expect(dead[0].payload.full_name).toBe('Ana Pérez');
  });

  test('una cola heredada en claro se sigue leyendo', async () => {
    // Escrita por una versión anterior al HITO 55: JSON plano, sin sobre.
    await AsyncStorage.setItem(
      RETRY_QUEUE_KEY,
      JSON.stringify([guestRec({ id: 'legacy:1' })]),
    );

    const due = await asyncStorageRetryStore.due(NOW);
    expect(due).toHaveLength(1);
    expect(due[0].payload.full_name).toBe('Ana Pérez');
    expect(due[0].payloadLocked).toBeUndefined();

    installKey(KEY_A);
    const client = fakeClient();
    const result = await drainRetryQueue(asyncStorageRetryStore, client, NOW);
    expect(result.succeeded).toBe(1);
    expect(client.upsert.mock.calls[0][1].full_name).toBe('Ana Pérez');
  });

  test('una cola heredada en claro se re-sella al volver a escribirla', async () => {
    await AsyncStorage.setItem(
      RETRY_QUEUE_KEY,
      JSON.stringify([guestRec({ id: 'legacy:1' })]),
    );
    installKey(KEY_A);

    // Cualquier escritura de la cola la migra (acá: encolar otra fila).
    await enqueueFailed(guestRec({ id: 'guests:g2:2', payload: { id: 'g2', full_name: 'Beto' } }));

    const stored = await rawQueue();
    assertNoPii(stored);
    expect(stored).toContain('enc1.');
  });

  test('soft-delete con { id } se sella y sigue drenando el id correcto', async () => {
    installKey(KEY_A);
    await enqueueFailed(guestRec({ id: 'guests:g1:del:1', op: 'soft-delete', payload: { id: 'g1' } }));

    expect(await rawQueue()).not.toContain('"g1"');

    const client = fakeClient();
    const result = await drainRetryQueue(asyncStorageRetryStore, client, NOW);

    expect(result.succeeded).toBe(1);
    expect(client.softDelete).toHaveBeenCalledTimes(1);
    expect(client.softDelete.mock.calls[0][1]).toBe('g1');
  });
});

describe('fallo cerrado con llave ausente o ajena', () => {
  test('con otra llave no se sube nada y el registro va a cuarentena cifrado', async () => {
    installKey(KEY_A);
    await enqueueFailed(guestRec());

    installKey(KEY_B); // otro dispositivo / keystore restaurado
    const client = fakeClient();
    const result = await drainRetryQueue(asyncStorageRetryStore, client, NOW);

    expect(client.upsert).not.toHaveBeenCalled();
    expect(result).toMatchObject({ locked: 1, deadLettered: 1, succeeded: 0 });
    expect((result.errors[0].error as any).code).toBe('NO_KEY');

    expect(await pendingCount()).toBe(0);
    const stored = await rawDead();
    assertNoPii(stored);
    expect(stored).toContain('enc1.');
  });

  test('sin llave instalada tampoco se interpreta el sobre como dato', async () => {
    installKey(KEY_A);
    await enqueueFailed(guestRec());
    resetFieldCrypto();

    const due = await asyncStorageRetryStore.due(NOW);
    expect(due).toHaveLength(1);
    expect(due[0].payloadLocked).toBe(true);
    expect((due[0].payload as any).full_name).toBeUndefined();

    const client = fakeClient();
    const result = await drainRetryQueue(asyncStorageRetryStore, client, NOW);
    expect(client.upsert).not.toHaveBeenCalled();
    expect(result.locked).toBe(1);
  });

  test('al recuperar la llave, la cuarentena se reencola y sube en claro', async () => {
    installKey(KEY_A);
    await enqueueFailed(guestRec());

    installKey(KEY_B);
    await drainRetryQueue(asyncStorageRetryStore, fakeClient(), NOW);
    expect(await loadDeadLetters()).toHaveLength(1);

    installKey(KEY_A); // la llave correcta vuelve
    const requeued = await requeueDeadLetters(undefined, NOW);
    expect(requeued).toEqual({ requeued: 1, skipped: 0 });

    const client = fakeClient();
    const result = await drainRetryQueue(asyncStorageRetryStore, client, NOW);
    expect(result.succeeded).toBe(1);
    expect(client.upsert.mock.calls[0][1]).toMatchObject({
      full_name: 'Ana Pérez',
      phone: '+5491155550000',
    });
  });

  test('pendingCount cuenta los registros bloqueados sin lanzar', async () => {
    installKey(KEY_A);
    await enqueueFailed(guestRec());
    resetFieldCrypto();
    expect(await pendingCount()).toBe(1);
  });
});
