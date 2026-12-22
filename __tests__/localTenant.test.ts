import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  LAST_USER_KEY,
  TENANT_STORAGE_KEYS,
  TENANT_STORAGE_PREFIXES,
  applyTenantTransition,
  decideTenantTransition,
  wipeLocalTenantData,
  type TenantTransitionDeps,
} from '../src/db/localTenant';
import { RETRY_QUEUE_KEY, RETRY_DEAD_KEY } from '../src/sync/RetryQueue';
import { MEMBERS_OUTBOX_KEY, MEMBERS_OUTBOX_DEAD_KEY } from '../src/lib/membersOutbox';
import { PENDING_INVITE_KEY } from '../src/lib/pendingInvite';
import { MEMBERS_CACHE_PREFIX } from '../src/lib/membersCache';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 44: aislamiento de datos locales entre usuarios del mismo dispositivo.

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function memoryDeps(seed: Record<string, string> = {}) {
  const store = new Map(Object.entries(seed));
  const log = { resets: 0 };
  const deps: TenantTransitionDeps = {
    readLastUser: async () => store.get(LAST_USER_KEY) ?? null,
    writeLastUser: async (id) => {
      store.set(LAST_USER_KEY, id);
    },
    removeItem: async (key) => {
      store.delete(key);
    },
    allKeys: async () => [...store.keys()],
    resetDatabase: async () => {
      log.resets += 1;
    },
  };
  return { store, deps, log };
}

describe('decideTenantTransition', () => {
  test.each([
    [null, A, 'adopt'],
    [undefined, A, 'adopt'],
    ['', A, 'adopt'],
    [A, A, 'keep'],
    [A, null, 'keep'],
    [A, '', 'keep'],
    [A, B, 'wipe'],
    [A, `  ${B.toUpperCase()}  `, 'wipe'],
    [`  ${A.toUpperCase()}  `, A, 'keep'],
  ] as const)('%p -> %p = %p', (prev, next, expected) => {
    expect(decideTenantTransition(prev, next)).toBe(expected);
  });
});

describe('applyTenantTransition', () => {
  test('primer login: adopta el usuario sin borrar nada', async () => {
    const { store, deps, log } = memoryDeps({ [RETRY_QUEUE_KEY]: '[]' });
    await expect(applyTenantTransition(A, deps)).resolves.toBe('adopt');
    expect(store.get(LAST_USER_KEY)).toBe(A);
    expect(store.get(RETRY_QUEUE_KEY)).toBe('[]');
    expect(log.resets).toBe(0);
  });

  test('mismo usuario: conserva datos offline y no reescribe', async () => {
    const { store, deps, log } = memoryDeps({ [LAST_USER_KEY]: A, [MEMBERS_OUTBOX_KEY]: '[]' });
    await expect(applyTenantTransition(` ${A} `, deps)).resolves.toBe('keep');
    expect(store.get(MEMBERS_OUTBOX_KEY)).toBe('[]');
    expect(log.resets).toBe(0);
  });

  test('cerrar sesión conserva el rastro para el mismo usuario', async () => {
    const { store, deps, log } = memoryDeps({ [LAST_USER_KEY]: A, [PENDING_INVITE_KEY]: 'tok' });
    await expect(applyTenantTransition(null, deps)).resolves.toBe('keep');
    expect(store.get(PENDING_INVITE_KEY)).toBe('tok');
    expect(store.get(LAST_USER_KEY)).toBe(A);
    expect(log.resets).toBe(0);
  });

  test('usuario distinto: purga base y colas, conserva claves ajenas', async () => {
    const { store, deps, log } = memoryDeps({
      [LAST_USER_KEY]: A,
      [RETRY_QUEUE_KEY]: '[]',
      [RETRY_DEAD_KEY]: '[]',
      [MEMBERS_OUTBOX_KEY]: '[]',
      [MEMBERS_OUTBOX_DEAD_KEY]: '[]',
      [PENDING_INVITE_KEY]: 'tok',
      [`${MEMBERS_CACHE_PREFIX}evt-1`]: '{}',
      '@eventops/unrelated': 'keep-me',
    });

    await expect(applyTenantTransition(B, deps)).resolves.toBe('wipe');

    expect(log.resets).toBe(1);
    expect(store.get(LAST_USER_KEY)).toBe(B);
    for (const key of [
      RETRY_QUEUE_KEY,
      RETRY_DEAD_KEY,
      MEMBERS_OUTBOX_KEY,
      MEMBERS_OUTBOX_DEAD_KEY,
      PENDING_INVITE_KEY,
      `${MEMBERS_CACHE_PREFIX}evt-1`,
    ]) {
      expect(store.has(key)).toBe(false);
    }
    expect(store.get('@eventops/unrelated')).toBe('keep-me');
  });
});

describe('wipeLocalTenantData', () => {
  test('declara las claves de inquilino esperadas', () => {
    expect(TENANT_STORAGE_KEYS).toEqual(
      expect.arrayContaining([
        RETRY_QUEUE_KEY,
        RETRY_DEAD_KEY,
        MEMBERS_OUTBOX_KEY,
        MEMBERS_OUTBOX_DEAD_KEY,
        PENDING_INVITE_KEY,
      ]),
    );
    expect(TENANT_STORAGE_PREFIXES).toContain(MEMBERS_CACHE_PREFIX);
  });

  test('integración con AsyncStorage real (mock oficial): borra por clave y prefijo', async () => {
    await AsyncStorage.clear();
    await AsyncStorage.multiSet([
      [LAST_USER_KEY, A],
      [RETRY_QUEUE_KEY, '[]'],
      [`${MEMBERS_CACHE_PREFIX}evt-9`, '{}'],
      ['@eventops/unrelated', 'x'],
    ]);

    const deps: TenantTransitionDeps = {
      readLastUser: async () => (await AsyncStorage.getItem(LAST_USER_KEY)) ?? null,
      writeLastUser: async (id) => {
        await AsyncStorage.setItem(LAST_USER_KEY, id);
      },
      removeItem: async (key) => {
        await AsyncStorage.removeItem(key);
      },
      allKeys: async () => (await AsyncStorage.getAllKeys()) ?? [],
      resetDatabase: async () => {},
    };

    await expect(applyTenantTransition(B, deps)).resolves.toBe('wipe');

    const left = (await AsyncStorage.getAllKeys()) ?? [];
    expect(left).not.toContain(RETRY_QUEUE_KEY);
    expect(left).not.toContain(`${MEMBERS_CACHE_PREFIX}evt-9`);
    expect(left).toContain('@eventops/unrelated');
    expect(await AsyncStorage.getItem(LAST_USER_KEY)).toBe(B);
  });
});
