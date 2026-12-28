// HITO 88: lógica pura de la papelera (parseo, errores, textos).

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import {
  formatTrashLine,
  isEventId,
  mergeTrashPages,
  parseRestoreCount,
  parseTrashPage,
  parseTrashRows,
  restoreOutcome,
  trashCursorFilter,
  trashErrorOf,
  TRASH_ERROR_TEXT,
} from '../src/trash/trash';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const DELETED_AT = '2026-12-20T10:00:00.000Z';
const DELETED_MS = Date.parse(DELETED_AT);

describe('parseTrashRows', () => {
  test('una fila completa se vuelve una entrada de papelera', () => {
    const parsed = parseTrashRows([
      { id: ID_A, name: 'Boda Ana', event_date: '2027-01-15T00:00:00.000Z', updated_at: DELETED_AT },
    ]);
    expect(parsed).toEqual({
      ok: true,
      events: [
        {
          id: ID_A,
          name: 'Boda Ana',
          eventDate: Date.parse('2027-01-15T00:00:00.000Z'),
          deletedAt: DELETED_MS,
        },
      ],
    });
  });

  test('sin nombre cae a un texto explícito y sin fecha a null', () => {
    const parsed = parseTrashRows([{ id: ID_A, name: '   ', event_date: null, updated_at: DELETED_AT }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.events[0].name).toBe('Evento sin nombre');
    expect(parsed.events[0].eventDate).toBeNull();
  });

  test('usa last_write_at si el backend no manda updated_at', () => {
    const parsed = parseTrashRows([{ id: ID_A, name: 'X', last_write_at: DELETED_AT }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.events[0].deletedAt).toBe(DELETED_MS);
  });

  test('lista vacía es válida (papelera vacía, no error)', () => {
    expect(parseTrashRows([])).toEqual({ ok: true, events: [] });
  });

  test('un id que no es uuid invalida la respuesta', () => {
    expect(parseTrashRows([{ id: 'no-uuid', updated_at: DELETED_AT }])).toEqual({
      ok: false,
      code: 'bad_response',
      message: TRASH_ERROR_TEXT.bad_response,
    });
  });

  test('una fila sin reloj de borrado no se inventa', () => {
    expect(parseTrashRows([{ id: ID_A }]).ok).toBe(false);
  });

  test('una respuesta que no es lista es bad_response', () => {
    expect(parseTrashRows(null).ok).toBe(false);
    expect(parseTrashRows({ data: [] }).ok).toBe(false);
  });
});

describe('isEventId', () => {
  test('acepta uuid y rechaza el resto', () => {
    expect(isEventId(ID_A)).toBe(true);
    expect(isEventId('  ')).toBe(false);
    expect(isEventId(42)).toBe(false);
    expect(isEventId(undefined)).toBe(false);
  });
});

describe('parseRestoreCount', () => {
  test('escalar y array de un elemento', () => {
    expect(parseRestoreCount(1)).toEqual({ ok: true, restored: 1 });
    expect(parseRestoreCount(0)).toEqual({ ok: true, restored: 0 });
    expect(parseRestoreCount([2])).toEqual({ ok: true, restored: 2 });
  });

  test('formas inválidas no se leen como cero', () => {
    expect(parseRestoreCount(null).ok).toBe(false);
    expect(parseRestoreCount('1').ok).toBe(false);
    expect(parseRestoreCount(1.5).ok).toBe(false);
    expect(parseRestoreCount(-1).ok).toBe(false);
    expect(parseRestoreCount([1, 2]).ok).toBe(false);
  });
});

describe('restoreOutcome', () => {
  test('una fila restaurada es éxito y avisa del sync', () => {
    const outcome = restoreOutcome(1);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.message).toContain('restaurado');
    expect(outcome.message).toContain('Sincronizando');
  });

  test('cero filas es un fallo explícito, no silencio', () => {
    const outcome = restoreOutcome(0);
    expect(outcome).toEqual({
      ok: false,
      code: 'not_restorable',
      message: TRASH_ERROR_TEXT.not_restorable,
    });
  });
});

describe('trashErrorOf', () => {
  test('red caída -> network', () => {
    expect(trashErrorOf(new Error('Network request failed')).code).toBe('network');
  });

  test('42501 -> forbidden (RLS)', () => {
    expect(trashErrorOf({ code: '42501', message: 'insufficient privilege' }).code).toBe('forbidden');
  });

  test('PGRST301 -> unauthorized', () => {
    expect(trashErrorOf({ code: 'PGRST301', message: 'JWT expired' }).code).toBe('unauthorized');
  });

  test('42P01 -> schema (falta la migración)', () => {
    expect(trashErrorOf({ code: '42P01', message: 'relation does not exist' }).code).toBe('schema');
  });

  test('un error desconocido es server, no offline', () => {
    expect(trashErrorOf(new Error('boom')).code).toBe('server');
  });
});

describe('formatTrashLine', () => {
  test('incluye nombre, fecha del evento y antigüedad del borrado', () => {
    const line = formatTrashLine(
      { id: ID_A, name: 'Boda Ana', eventDate: Date.parse('2027-01-15T00:00:00Z'), deletedAt: DELETED_MS },
      DELETED_MS + 3 * 60 * 60 * 1000,
    );
    expect(line).toBe('Boda Ana · 2027-01-15 · borrado hace 3 h');
  });

  test('sin fecha de evento lo dice', () => {
    const line = formatTrashLine(
      { id: ID_B, name: 'Corporativo', eventDate: null, deletedAt: DELETED_MS },
      DELETED_MS + 30 * 1000,
    );
    expect(line).toContain('sin fecha');
    expect(line).toContain('hace unos segundos');
  });
});

describe('trashCursorFilter', () => {
  test('construye el keyset exacto con microsegundos y desempate por id', () => {
    expect(
      trashCursorFilter({ updatedAt: '2026-12-20T10:00:00.123456+00:00', id: ID_A }),
    ).toBe(
      `updated_at.lt.2026-12-20T10:00:00.123456Z,and(updated_at.eq.2026-12-20T10:00:00.123456Z,id.lt.${ID_A})`,
    );
  });

  test('normaliza espacio y offset +00 sin perder precisión', () => {
    expect(trashCursorFilter({ updatedAt: '2026-12-20 10:00:00.987654+00', id: ID_B })).toBe(
      `updated_at.lt.2026-12-20T10:00:00.987654Z,and(updated_at.eq.2026-12-20T10:00:00.987654Z,id.lt.${ID_B})`,
    );
  });

  test('un cursor con filtros inyectados o id inválido no se usa', () => {
    expect(trashCursorFilter({ updatedAt: `${DELETED_AT},or(id.gt.0000)`, id: ID_A })).toBeNull();
    expect(trashCursorFilter({ updatedAt: DELETED_AT, id: 'no-uuid' })).toBeNull();
    expect(trashCursorFilter({ updatedAt: '', id: ID_A })).toBeNull();
    expect(trashCursorFilter(null)).toBeNull();
  });
});

describe('parseTrashPage', () => {
  const row = (id: string, updatedAt: string) => ({ id, name: 'X', updated_at: updatedAt });

  test('una página llena deja cursor con la última fila exacta', () => {
    const parsed = parseTrashPage(
      [row(ID_A, '2026-12-20T10:00:00.123456+00:00'), row(ID_B, '2026-12-19T09:00:00+00:00')],
      2,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.nextCursor).toEqual({
      updatedAt: '2026-12-19T09:00:00Z',
      id: ID_B,
    });
  });

  test('una página corta no tiene continuación', () => {
    const parsed = parseTrashPage([row(ID_A, DELETED_AT)], 2);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.nextCursor).toBeNull();
  });

  test('una página llena sin updated_at paginable es bad_response, no un corte silencioso', () => {
    const parsed = parseTrashPage([{ id: ID_A, last_write_at: DELETED_AT }], 1);
    expect(parsed).toEqual({
      ok: false,
      code: 'bad_response',
      message: TRASH_ERROR_TEXT.bad_response,
    });
  });

  test('un límite inválido cae al tamaño de página por defecto', () => {
    const parsed = parseTrashPage([row(ID_A, DELETED_AT)], 0);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.nextCursor).toBeNull();
  });
});

describe('mergeTrashPages', () => {
  const event = (id: string): { id: string; name: string; eventDate: null; deletedAt: number } => ({
    id,
    name: id,
    eventDate: null,
    deletedAt: DELETED_MS,
  });

  test('deduplica por id conservando la primera aparición', () => {
    const merged = mergeTrashPages([event(ID_A), event(ID_B)], [event(ID_B), event(ID_A)]);
    expect(merged.map((item) => item.id)).toEqual([ID_A, ID_B]);
  });

  test('agrega las filas nuevas en el orden recibido', () => {
    const merged = mergeTrashPages([event(ID_A)], [event(ID_B)]);
    expect(merged.map((item) => item.id)).toEqual([ID_A, ID_B]);
  });
});
