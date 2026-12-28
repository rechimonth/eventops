// HITO 88: transporte de la papelera con un almacén inyectado (sin red real).
// Lo que se verifica es la orquestación: qué se pide, cómo se clasifica el fallo
// y qué se le dice al organizador. El SQL se prueba en `test:rls`.

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import { listDeletedEvents, restoreDeletedEvent, type TrashStore } from '../src/trash/trashClient';
import { TRASH_ERROR_TEXT, TRASH_LIMIT } from '../src/trash/trash';

const ID = '11111111-1111-4111-8111-111111111111';

function store(
  overrides: Partial<TrashStore> = {},
): TrashStore & { listCalls: number[]; restoreCalls: string[] } {
  const listCalls: number[] = [];
  const restoreCalls: string[] = [];
  const base: TrashStore = {
    list: async () => ({ data: [], error: null }),
    restore: async () => ({ data: 1, error: null }),
    ...overrides,
  };
  return {
    listCalls,
    restoreCalls,
    list: async (limit: number) => {
      listCalls.push(limit);
      return base.list(limit);
    },
    restore: async (id: string) => {
      restoreCalls.push(id);
      return base.restore(id);
    },
  };
}

describe('listDeletedEvents', () => {
  test('pide el tope de la papelera y devuelve las filas parseadas', async () => {
    const fake = store({
      list: async () => ({
        data: [{ id: ID, name: 'Boda', event_date: null, updated_at: '2026-12-20T10:00:00Z' }],
        error: null,
      }),
    });
    const result = await listDeletedEvents(fake);
    expect(fake.listCalls).toEqual([TRASH_LIMIT]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.events).toHaveLength(1);
    expect(result.events[0].id).toBe(ID);
  });

  test('un error de permiso no se disfraza de lista vacía', async () => {
    const result = await listDeletedEvents(
      store({ list: async () => ({ data: null, error: { code: '42501', message: 'denied' } }) }),
    );
    expect(result).toEqual({ ok: false, code: 'forbidden', message: TRASH_ERROR_TEXT.forbidden });
  });

  test('sin conexión se reporta como network', async () => {
    const result = await listDeletedEvents(
      store({
        list: async () => {
          throw new Error('Network request failed');
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('network');
  });

  test('data nula sin error es respuesta inválida', async () => {
    const result = await listDeletedEvents(store({ list: async () => ({ data: null, error: null }) }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('bad_response');
  });
});

describe('restoreDeletedEvent', () => {
  test('restaura y avisa que sigue el sync', async () => {
    const fake = store();
    const result = await restoreDeletedEvent(fake, ID);
    expect(fake.restoreCalls).toEqual([ID]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.message).toContain('Sincronizando');
  });

  test('un id inválido no llega al servidor', async () => {
    const fake = store();
    const result = await restoreDeletedEvent(fake, 'no-uuid');
    expect(fake.restoreCalls).toEqual([]);
    expect(result).toEqual({ ok: false, code: 'invalid_id', message: TRASH_ERROR_TEXT.invalid_id });
  });

  test('0 filas restauradas es un no explícito', async () => {
    const result = await restoreDeletedEvent(store({ restore: async () => ({ data: 0, error: null }) }), ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not_restorable');
  });

  test('una respuesta con forma rara no se lee como cero', async () => {
    const result = await restoreDeletedEvent(
      store({ restore: async () => ({ data: { restored: 1 }, error: null }) }),
      ID,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('bad_response');
  });

  test('RLS / sesión vencida se clasifican distinto', async () => {
    const forbidden = await restoreDeletedEvent(
      store({ restore: async () => ({ data: null, error: { code: '42501', message: 'denied' } }) }),
      ID,
    );
    const auth = await restoreDeletedEvent(
      store({ restore: async () => ({ data: null, error: { code: 'PGRST301', message: 'JWT expired' } }) }),
      ID,
    );
    expect(forbidden).toMatchObject({ ok: false, code: 'forbidden' });
    expect(auth).toMatchObject({ ok: false, code: 'unauthorized' });
  });

  test('un error lanzado por el transporte no rompe el panel', async () => {
    const result = await restoreDeletedEvent(
      store({
        restore: async () => {
          throw new Error('socket hang up');
        },
      }),
      ID,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('network');
  });
});
