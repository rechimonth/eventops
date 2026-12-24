import type { Database } from '@nozbe/watermelondb';
import {
  ENCRYPTED_QUEUE_KEYS,
  hasExistingEncryptedData,
  type EncryptedDataStore,
} from '../src/db/keyRecoveryGuard';

function fakeDatabase(rows: Record<string, unknown[]> = {}, fail = false): Database {
  return {
    get: (table: string) => ({
      query: () => ({
        fetch: async () => {
          if (fail) throw new Error('database unavailable');
          return rows[table] ?? [];
        },
      }),
    }),
  } as unknown as Database;
}

function fakeStore(values: Record<string, string> = {}): EncryptedDataStore {
  return {
    async getItem(key) {
      return values[key] ?? null;
    },
  };
}

describe('key recovery guard', () => {
  test('detecta sobres en columnas sensibles sin leer getters del modelo', async () => {
    const db = fakeDatabase({
      guests: [{ _raw: { phone: 'enc1.iv.ciphertext', full_name: 'Ana' } }],
    });
    await expect(hasExistingEncryptedData(db, fakeStore())).resolves.toBe(true);
  });

  test('no confunde valores legacy en claro con ciphertext', async () => {
    const db = fakeDatabase({
      guests: [{ _raw: { phone: '+54 11 5555 0000', full_name: 'Ana' } }],
      events: [{ _raw: { venue: 'Salón Norte' } }],
    });
    await expect(hasExistingEncryptedData(db, fakeStore())).resolves.toBe(false);
  });

  test('detecta el outbox de colaboradores cifrado', async () => {
    const store = fakeStore({
      [ENCRYPTED_QUEUE_KEYS[2]]: JSON.stringify({
        __eventops_sealed: 'enc1.iv.ciphertext',
      }),
    });
    await expect(hasExistingEncryptedData(fakeDatabase(), store)).resolves.toBe(true);
  });

  test('detecta payload cifrado dentro de la cola de reintentos', async () => {
    const store = fakeStore({
      [ENCRYPTED_QUEUE_KEYS[0]]: JSON.stringify([
        { id: 'r1', table: 'guests', payload: { __eventops_sealed: 'enc1.iv.ciphertext' } },
      ]),
    });
    await expect(hasExistingEncryptedData(fakeDatabase(), store)).resolves.toBe(true);
  });

  test('un almacenamiento de cola malformado que contiene un marcador no se ignora', async () => {
    const store = fakeStore({
      [ENCRYPTED_QUEUE_KEYS[3]]: '{"partial":"enc1.iv.ciphertext"',
    });
    await expect(hasExistingEncryptedData(fakeDatabase(), store)).resolves.toBe(true);
  });

  test('una inspección fallida propaga el error para impedir generar otra clave', async () => {
    await expect(hasExistingEncryptedData(fakeDatabase({}, true), fakeStore())).rejects.toThrow(
      'database unavailable',
    );
  });
});
