import {
  TABLE_DEPENDENCIES,
  TABLE_PUSH_RANK,
  computePushRanks,
  orderRecordsForDrain,
  orderTablesForPush,
  orderedPushableChanges,
  pushRankOf,
  writableSyncTables,
} from '../src/sync/pushOrder';
import { SYNC_TABLES, TABLE_COLUMNS, type SyncTable } from '../src/sync/mapping';
import { isPullOnlyTable } from '../src/sync/tableScope';

describe('orden de push padre → hijo (HITO 42)', () => {
  test('el grafo declara todas las tablas sincronizadas', () => {
    for (const table of SYNC_TABLES) {
      expect(TABLE_DEPENDENCIES[table]).toBeDefined();
    }
  });

  test('cada dependencia existe como columna FK en la tabla', () => {
    // `events` es la raíz (owner_id); las demás cuelgan de `<padre>_id`.
    const fkColumn: Record<string, string> = { events: 'event_id', providers: 'provider_id' };
    for (const table of SYNC_TABLES) {
      for (const parent of TABLE_DEPENDENCIES[table]) {
        expect(TABLE_COLUMNS[table]).toContain(fkColumn[parent]);
      }
    }
  });

  test('events se empuja antes que sus hijos y timeline_nodes al final', () => {
    expect(TABLE_PUSH_RANK.events).toBe(0);
    for (const child of ['guests', 'providers', 'budget_items'] as const) {
      expect(TABLE_PUSH_RANK[child]).toBeGreaterThan(TABLE_PUSH_RANK.events);
    }
    // timeline_nodes referencia events y providers: va después de ambos.
    expect(TABLE_PUSH_RANK.timeline_nodes).toBeGreaterThan(TABLE_PUSH_RANK.providers);
    expect(TABLE_PUSH_RANK.timeline_nodes).toBeGreaterThan(TABLE_PUSH_RANK.events);
  });

  test('ordena entradas aunque lleguen con el hijo primero', () => {
    const entries: Array<[SyncTable, string]> = [
      ['timeline_nodes', 'tn'],
      ['guests', 'g'],
      ['events', 'e'],
      ['providers', 'p'],
      ['budget_items', 'b'],
    ];
    expect(orderTablesForPush(entries).map(([table]) => table)).toEqual([
      'events',
      'guests',
      'providers',
      'budget_items',
      'timeline_nodes',
    ]);
  });

  test('es estable dentro de un mismo rango', () => {
    const entries: Array<[SyncTable, string]> = [
      ['providers', 'p'],
      ['guests', 'g'],
      ['budget_items', 'b'],
    ];
    expect(orderTablesForPush(entries).map(([table]) => table)).toEqual([
      'providers',
      'guests',
      'budget_items',
    ]);
  });

  test('una tabla desconocida queda al final', () => {
    const entries = [
      ['tabla_fantasma', 'x'],
      ['guests', 'g'],
      ['events', 'e'],
    ] as unknown as Array<[SyncTable, string]>;
    expect(orderTablesForPush(entries).map(([table]) => table)).toEqual([
      'events',
      'guests',
      'tabla_fantasma',
    ]);
    expect(pushRankOf('tabla_fantasma')).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('orderedPushableChanges filtra pull-only y ordena', () => {
    const changes = {
      guests: { created: [{ id: 'g1' }], updated: [], deleted: [] },
      audit_logs: { created: [{ id: 'a1' }], updated: [], deleted: [] },
      events: { created: [{ id: 'e1' }], updated: [], deleted: [] },
    };
    expect(orderedPushableChanges(changes).map(([table]) => table)).toEqual([
      'events',
      'guests',
    ]);
  });

  test('un ciclo de dependencias falla en vez de producir un orden arbitrario', () => {
    expect(() =>
      computePushRanks({ a: ['b'], b: ['a'] }),
    ).toThrow(/ciclo de dependencias/);
  });

  test('toda tabla escribible tiene rango; audit_logs (pull-only) no se empuja', () => {
    const writable = writableSyncTables();
    for (const table of SYNC_TABLES) {
      if (isPullOnlyTable(table)) {
        expect(writable).not.toContain(table);
      } else {
        expect(writable).toContain(table);
      }
    }
  });

  test('el drenaje ordena la cola padre → hijo respetando el FIFO por tabla', () => {
    const records = [
      { id: 'q1', table: 'guests' },
      { id: 'q2', table: 'events' },
      { id: 'q3', table: 'guests' },
      { id: 'q4', table: 'timeline_nodes' },
      { id: 'q5', table: 'events' },
    ];
    expect(orderRecordsForDrain(records).map((r) => r.id)).toEqual([
      'q2',
      'q5',
      'q1',
      'q3',
      'q4',
    ]);
  });
});
