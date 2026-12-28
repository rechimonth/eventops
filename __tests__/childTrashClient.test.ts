// HITO 90: transporte de la papelera de hijos con un almacén inyectado.
// Se verifica la orquestación (qué se pide, qué se valida antes de la red y qué
// se le dice al organizador). El SQL se prueba en `test:rls`.

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import {
  listDeletedChildren,
  restoreDeletedChild,
  type ChildTrashStore,
} from '../src/trash/childTrashClient';
import {
  CHILD_TRASH_ERROR_TEXT,
  CHILD_TRASH_LIMIT,
  type ChildTrashCursor,
  type RestorableChildTable,
} from '../src/trash/childTrash';

const EVENT = '33333333-3333-4333-8333-333333333333';
const ID = '11111111-1111-4111-8111-111111111111';

interface Recorder {
  store: ChildTrashStore;
  listCalls: {
    table: RestorableChildTable;
    eventId: string;
    limit: number;
    cursor: ChildTrashCursor | null;
  }[];
  restoreCalls: { eventId: string; table: RestorableChildTable; id: string }[];
}

function recorder(overrides: Partial<ChildTrashStore> = {}): Recorder {
  const listCalls: Recorder['listCalls'] = [];
  const restoreCalls: Recorder['restoreCalls'] = [];
  const base: ChildTrashStore = {
    list: async () => ({ data: [], error: null }),
    restore: async () => ({ data: 1, error: null }),
    ...overrides,
  };
  return {
    listCalls,
    restoreCalls,
    store: {
      list: async (table, eventId, limit, cursor) => {
        listCalls.push({ table, eventId, limit, cursor });
        return base.list(table, eventId, limit, cursor);
      },
      restore: async (eventId, table, id) => {
        restoreCalls.push({ eventId, table, id });
        return base.restore(eventId, table, id);
      },
    },
  };
}

/** uuid determinista para llenar una página. */
function syntheticId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

describe('listDeletedChildren', () => {
  test('pide la tabla del evento con el tope y devuelve las filas parseadas', async () => {
    const fake = recorder({
      list: async () => ({
        data: [{ id: ID, full_name: 'Ana', updated_at: '2026-12-20T10:00:00Z' }],
        error: null,
      }),
    });
    const result = await listDeletedChildren(fake.store, EVENT, 'guests');
    expect(fake.listCalls).toEqual([
      { table: 'guests', eventId: EVENT, limit: CHILD_TRASH_LIMIT, cursor: null },
    ]);
    expect(result).toEqual({
      ok: true,
      items: [
        { id: ID, table: 'guests', label: 'Ana', deletedAt: Date.parse('2026-12-20T10:00:00Z') },
      ],
      nextCursor: null,
    });
  });

  test('una página llena devuelve el cursor exacto de la última fila', async () => {
    const rows = Array.from({ length: CHILD_TRASH_LIMIT }, (_, index) => ({
      id: syntheticId(index),
      full_name: `Invitado ${index}`,
      updated_at: `2026-12-20T10:00:00.${String(index).padStart(6, '0')}+00:00`,
    }));
    const fake = recorder({ list: async () => ({ data: rows, error: null }) });
    const result = await listDeletedChildren(fake.store, EVENT, 'guests');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const last = rows[rows.length - 1];
    expect(result.nextCursor).toEqual({
      updatedAt: last.updated_at.replace('+00:00', 'Z'),
      id: last.id,
    });
  });

  test('reenvía el cursor al almacén para pedir la página siguiente', async () => {
    const cursor: ChildTrashCursor = { updatedAt: '2026-12-20T10:00:00.123456Z', id: ID };
    const fake = recorder();
    const result = await listDeletedChildren(fake.store, EVENT, 'providers', cursor);
    expect(result.ok).toBe(true);
    expect(fake.listCalls).toEqual([
      { table: 'providers', eventId: EVENT, limit: CHILD_TRASH_LIMIT, cursor },
    ]);
  });

  test('un cursor corrupto no llega a la red', async () => {
    const fake = recorder();
    const result = await listDeletedChildren(fake.store, EVENT, 'guests', {
      updatedAt: '2026-12-20T10:00:00Z,or(id.gt.0000)',
      id: ID,
    });
    expect(result).toEqual({
      ok: false,
      code: 'bad_response',
      message: CHILD_TRASH_ERROR_TEXT.bad_response,
    });
    expect(fake.listCalls).toEqual([]);
  });

  test('una tabla fuera de la lista blanca no llega a la red', async () => {
    const fake = recorder();
    const result = await listDeletedChildren(fake.store, EVENT, 'events' as never);
    expect(result).toEqual({
      ok: false,
      code: 'invalid_table',
      message: CHILD_TRASH_ERROR_TEXT.invalid_table,
    });
    expect(fake.listCalls).toEqual([]);
  });

  test('un eventId inválido no llega a la red', async () => {
    const fake = recorder();
    const result = await listDeletedChildren(fake.store, 'no-es-uuid', 'guests');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid_id');
    expect(fake.listCalls).toEqual([]);
  });

  test('un error del almacén (RLS) se clasifica, no se silencia', async () => {
    const fake = recorder({
      list: async () => ({ data: null, error: { code: '42501', message: 'denied' } }),
    });
    const result = await listDeletedChildren(fake.store, EVENT, 'providers');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('forbidden');
  });

  test('una excepción de red es network', async () => {
    const fake = recorder({
      list: async () => {
        throw new Error('Network request failed');
      },
    });
    const result = await listDeletedChildren(fake.store, EVENT, 'budget_items');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('network');
  });

  test('una respuesta con forma inesperada es bad_response', async () => {
    const fake = recorder({ list: async () => ({ data: { id: ID }, error: null }) });
    const result = await listDeletedChildren(fake.store, EVENT, 'timeline_nodes');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('bad_response');
  });
});

describe('restoreDeletedChild', () => {
  test('pasa evento, tabla e id tal cual al servidor', async () => {
    const fake = recorder({ restore: async () => ({ data: 1, error: null }) });
    const result = await restoreDeletedChild(fake.store, EVENT, 'guests', ID);
    expect(fake.restoreCalls).toEqual([{ eventId: EVENT, table: 'guests', id: ID }]);
    expect(result.ok).toBe(true);
  });

  test('normaliza espacios alrededor de los uuid', async () => {
    const fake = recorder();
    await restoreDeletedChild(fake.store, ` ${EVENT} `, 'guests', ` ${ID} `);
    expect(fake.restoreCalls).toEqual([{ eventId: EVENT, table: 'guests', id: ID }]);
  });

  test('un id inválido no llega al servidor', async () => {
    const fake = recorder();
    const result = await restoreDeletedChild(fake.store, EVENT, 'guests', 'x');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid_id');
    expect(fake.restoreCalls).toEqual([]);
  });

  test('una tabla inválida no llega al servidor', async () => {
    const fake = recorder();
    const result = await restoreDeletedChild(fake.store, EVENT, 'events' as never, ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid_table');
    expect(fake.restoreCalls).toEqual([]);
  });

  test('0 filas se reporta como no restaurable (no un éxito vacío)', async () => {
    const fake = recorder({ restore: async () => ({ data: 0, error: null }) });
    const result = await restoreDeletedChild(fake.store, EVENT, 'guests', ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not_restorable');
  });

  test('una respuesta escalar no entera es bad_response', async () => {
    const fake = recorder({ restore: async () => ({ data: 'uno', error: null }) });
    const result = await restoreDeletedChild(fake.store, EVENT, 'guests', ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('bad_response');
  });

  test('un array de un elemento también se acepta (RPC como SETOF)', async () => {
    const fake = recorder({ restore: async () => ({ data: [1], error: null }) });
    const result = await restoreDeletedChild(fake.store, EVENT, 'guests', ID);
    expect(result.ok).toBe(true);
  });

  test('un error de la RPC se clasifica', async () => {
    const fake = recorder({
      restore: async () => ({ data: null, error: { code: 'PGRST301', message: 'JWT expired' } }),
    });
    const result = await restoreDeletedChild(fake.store, EVENT, 'guests', ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('unauthorized');
  });
});
