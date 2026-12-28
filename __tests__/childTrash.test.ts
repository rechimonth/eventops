// HITO 90: lógica pura de la papelera de hijos (parseo, errores, textos).

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import {
  CHILD_LABEL_COLUMN,
  CHILD_TABLE_LABEL,
  CHILD_TRASH_ERROR_TEXT,
  childRestoreOutcome,
  childTrashErrorOf,
  formatChildTrashLine,
  isRestorableChildTable,
  parseChildTrashRows,
  RESTORABLE_CHILD_TABLES,
} from '../src/trash/childTrash';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const DELETED_AT = '2026-12-20T10:00:00.000Z';
const DELETED_MS = Date.parse(DELETED_AT);

describe('lista blanca de tablas', () => {
  test('coincide con las tablas que la cascada de 0028 toca', () => {
    expect([...RESTORABLE_CHILD_TABLES].sort()).toEqual(
      ['budget_items', 'guests', 'providers', 'timeline_nodes'],
    );
  });

  test('rechaza tablas fuera de la lista', () => {
    expect(isRestorableChildTable('guests')).toBe(true);
    expect(isRestorableChildTable('events')).toBe(false);
    expect(isRestorableChildTable('audit_logs')).toBe(false);
    expect(isRestorableChildTable('users; drop table guests')).toBe(false);
    expect(isRestorableChildTable(null)).toBe(false);
  });

  test('cada tabla tiene etiqueta y columna de nombre', () => {
    for (const table of RESTORABLE_CHILD_TABLES) {
      expect(CHILD_TABLE_LABEL[table]).toBeTruthy();
      expect(CHILD_LABEL_COLUMN[table]).toBeTruthy();
    }
    expect(CHILD_LABEL_COLUMN.guests).toBe('full_name');
    expect(CHILD_LABEL_COLUMN.providers).toBe('name');
    expect(CHILD_LABEL_COLUMN.budget_items).toBe('concept');
    expect(CHILD_LABEL_COLUMN.timeline_nodes).toBe('title');
  });
});

describe('parseChildTrashRows', () => {
  test('usa la columna de nombre de cada tabla', () => {
    expect(parseChildTrashRows('guests', [{ id: ID_A, full_name: 'Ana Pérez', updated_at: DELETED_AT }])).toEqual({
      ok: true,
      items: [{ id: ID_A, table: 'guests', label: 'Ana Pérez', deletedAt: DELETED_MS }],
    });
    expect(parseChildTrashRows('providers', [{ id: ID_A, name: 'Catering', updated_at: DELETED_AT }])).toEqual({
      ok: true,
      items: [{ id: ID_A, table: 'providers', label: 'Catering', deletedAt: DELETED_MS }],
    });
    expect(parseChildTrashRows('budget_items', [{ id: ID_A, concept: 'Salón', updated_at: DELETED_AT }])).toEqual({
      ok: true,
      items: [{ id: ID_A, table: 'budget_items', label: 'Salón', deletedAt: DELETED_MS }],
    });
    expect(parseChildTrashRows('timeline_nodes', [{ id: ID_A, title: 'Ceremonia', updated_at: DELETED_AT }])).toEqual({
      ok: true,
      items: [{ id: ID_A, table: 'timeline_nodes', label: 'Ceremonia', deletedAt: DELETED_MS }],
    });
  });

  test('un nombre vacío cae a un texto explícito, no a una fila en blanco', () => {
    const parsed = parseChildTrashRows('guests', [{ id: ID_A, full_name: '   ', updated_at: DELETED_AT }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.items[0].label).toBe('(sin nombre)');
  });

  test('usa last_write_at si el backend no manda updated_at', () => {
    const parsed = parseChildTrashRows('guests', [{ id: ID_A, full_name: 'Ana', last_write_at: DELETED_AT }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.items[0].deletedAt).toBe(DELETED_MS);
  });

  test('lista vacía es válida (no hay nada borrado, no es error)', () => {
    expect(parseChildTrashRows('guests', [])).toEqual({ ok: true, items: [] });
  });

  test('un id inválido invalida la lista entera en vez de descartar la fila', () => {
    const parsed = parseChildTrashRows('guests', [
      { id: ID_A, full_name: 'Ana', updated_at: DELETED_AT },
      { id: 'no-es-uuid', full_name: 'Beto', updated_at: DELETED_AT },
    ]);
    expect(parsed).toEqual({
      ok: false,
      code: 'bad_response',
      message: CHILD_TRASH_ERROR_TEXT.bad_response,
    });
  });

  test('sin reloj de borrado no se inventa una fecha', () => {
    expect(parseChildTrashRows('guests', [{ id: ID_A, full_name: 'Ana' }]).ok).toBe(false);
  });

  test('una respuesta que no es arreglo es bad_response', () => {
    expect(parseChildTrashRows('guests', { id: ID_A }).ok).toBe(false);
    expect(parseChildTrashRows('guests', null).ok).toBe(false);
  });

  test('una tabla desconocida no parsea nada (defensa en profundidad)', () => {
    // El cliente valida antes de la red, pero el parser no confía en eso.
    expect(parseChildTrashRows('events' as never, []).ok).toBe(false);
  });
});

describe('childTrashErrorOf', () => {
  test('red caída -> network', () => {
    expect(childTrashErrorOf(new Error('Network request failed')).code).toBe('network');
  });

  test('42501 -> forbidden (RLS)', () => {
    expect(childTrashErrorOf({ code: '42501', message: 'insufficient privilege' }).code).toBe(
      'forbidden',
    );
  });

  test('PGRST301 -> unauthorized', () => {
    expect(childTrashErrorOf({ code: 'PGRST301', message: 'JWT expired' }).code).toBe('unauthorized');
  });

  test('42P01 -> schema y el texto nombra la migración 0030', () => {
    const mapped = childTrashErrorOf({ code: '42P01', message: 'relation does not exist' });
    expect(mapped.code).toBe('schema');
    expect(mapped.message).toContain('0030');
  });

  test('un error desconocido es server, no offline', () => {
    expect(childTrashErrorOf(new Error('boom')).code).toBe('server');
  });
});

describe('formatChildTrashLine', () => {
  test('incluye el nombre y la antigüedad del borrado', () => {
    const line = formatChildTrashLine(
      { id: ID_A, table: 'guests', label: 'Ana Pérez', deletedAt: DELETED_MS },
      DELETED_MS + 2 * 60 * 1000,
    );
    expect(line).toBe('Ana Pérez · borrado hace 2 min');
  });
});

describe('childRestoreOutcome', () => {
  test('1 fila es éxito y lo dice en singular', () => {
    const outcome = childRestoreOutcome('guests', 1);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.message).toContain('Invitado');
  });

  test('varias filas usan el plural de la tabla', () => {
    const outcome = childRestoreOutcome('budget_items', 3);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.message).toContain('3 ítems de presupuesto');
  });

  test('0 filas es un "no se restauró" explícito, no un éxito vacío', () => {
    const outcome = childRestoreOutcome('providers', 0);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('not_restorable');
    expect(outcome.message).toBe(CHILD_TRASH_ERROR_TEXT.not_restorable);
  });
});
