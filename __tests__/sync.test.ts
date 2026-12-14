import { pushPull, resolveConflict, type SyncClient } from '../src/db/sync';

test('empate contra tombstone: gana el borrado (no resucita)', () => {
  expect(resolveConflict({ id: 'a', last_write_at: 5 }, { id: 'a', last_write_at: 5, deleted: true })).toBe('remote');
  expect(resolveConflict({ id: 'a', last_write_at: 5, deleted: true }, { id: 'a', last_write_at: 5 })).toBe('local');
});

test('distinto timestamp: gana el mayor', () => {
  expect(resolveConflict({ id: 'a', last_write_at: 6 }, { id: 'a', last_write_at: 5, deleted: true })).toBe('local');
  expect(resolveConflict({ id: 'a', last_write_at: 4 }, { id: 'a', last_write_at: 5 })).toBe('remote');
});

// Cliente falso: devuelve filas remotas fijas y registra los upserts.
function fakeClient(remoteRows: Record<string, unknown>[]) {
  const upserts: Record<string, unknown>[] = [];
  const client: SyncClient = {
    from: () => ({
      select: async () => ({ data: remoteRows, error: null }),
      upsert: async (rows) => {
        upserts.push(...(Array.isArray(rows) ? rows : [rows]));
        return { error: null };
      },
    }),
  };
  return { client, upserts };
}

const ISO = '2024-01-01T00:00:00.000Z';
const MS = 1704067200000;

describe('pushPull bidireccional (LWW)', () => {
  test('empuja la fila local cuando su reloj es mayor', async () => {
    const { client, upserts } = fakeClient([
      { id: 'g1', full_name: 'remoto', last_write_at: ISO, updated_at: ISO },
    ]);
    const res = await pushPull(
      client,
      'guests',
      [{ id: 'g1', full_name: 'local', last_write_at: MS + 5000 }],
      { now: '2024-02-01T00:00:00.000Z', writer: 'u1' },
    );
    expect(res.pushed).toBe(1);
    expect(upserts).toHaveLength(1);
    expect(upserts[0].id).toBe('g1');
    expect(upserts[0].updated_at).toBe('2024-02-01T00:00:00.000Z');
    expect(upserts[0].last_write_at).toBe('2024-02-01T00:00:00.000Z');
    expect(upserts[0].last_writer).toBe('u1');
  });

  test('no empuja cuando el remoto es más nuevo', async () => {
    const { client, upserts } = fakeClient([
      { id: 'g1', full_name: 'remoto', last_write_at: ISO, updated_at: ISO },
    ]);
    const res = await pushPull(client, 'guests', [
      { id: 'g1', full_name: 'local', last_write_at: MS - 5000 },
    ]);
    expect(res.pushed).toBe(0);
    expect(upserts).toHaveLength(0);
  });

  test('empuja filas locales que no existen en remoto', async () => {
    const { client, upserts } = fakeClient([]);
    const res = await pushPull(client, 'budget_items', [
      { id: 'b1', concept: 'Sonido', amount: 100, last_write_at: MS },
    ]);
    expect(res.pushed).toBe(1);
    expect(upserts[0].id).toBe('b1');
  });

  test('en empate, un tombstone remoto gana y no se reescribe', async () => {
    const { client, upserts } = fakeClient([
      { id: 'g1', is_deleted: true, last_write_at: ISO, updated_at: ISO },
    ]);
    const res = await pushPull(client, 'guests', [
      { id: 'g1', full_name: 'local', last_write_at: MS },
    ]);
    expect(res.pushed).toBe(0);
    expect(upserts).toHaveLength(0);
  });

  test('devuelve filas remotas más nuevas que `since`, ya convertidas', async () => {
    const later = '2024-03-01T00:00:00.000Z';
    const { client } = fakeClient([
      { id: 'e1', name: 'Boda', created_at: later, updated_at: later, is_deleted: false },
    ]);
    const res = await pushPull(client, 'events', [], { since: MS });
    expect(res.pulled).toHaveLength(1);
    expect(res.pulled[0].created_at).toBe(Date.parse(later));
    expect(res.pulled[0].updated_at).toBe(Date.parse(later));
    expect(res.remote).toBe(1);
  });

  test('ignora filas remotas anteriores a `since`', async () => {
    const { client } = fakeClient([
      { id: 'e1', name: 'Boda', updated_at: ISO, is_deleted: false },
    ]);
    const res = await pushPull(client, 'events', [], { since: MS + 1000 });
    expect(res.pulled).toHaveLength(0);
  });
});
