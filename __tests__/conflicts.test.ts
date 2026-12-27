import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  CONFLICTS_KEY,
  EMPTY_CONFLICT_SUMMARY,
  MAX_CONFLICT_ITEMS,
  createConflictCollector,
  formatConflictSummary,
  normalizeConflictSummary,
  readConflicts,
  recordConflicts,
} from '../src/sync/conflicts';
import { TENANT_STORAGE_KEYS } from '../src/db/localTenant';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 85: conflictos LWW visibles. Se cubre el colector (que replica la
// condición de WatermelonDB: sólo es conflicto si había `_changed` local), el
// resumen/format, el parseo defensivo y el ciclo real de disco.

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('createConflictCollector', () => {
  it('no cuenta un registro sin cambios locales', () => {
    const c = createConflictCollector();
    c.resolve('guests', { id: 'g1', _status: 'synced', _changed: '' });
    c.resolve('guests', { id: 'g2', _status: 'updated', _changed: '' });
    c.resolve('guests', { id: 'g3', _status: 'updated' });
    expect(c.summary()).toEqual({ total: 0, byTable: {}, items: [] });
  });

  it('ignora estados que no son created/updated', () => {
    const c = createConflictCollector();
    c.resolve('guests', { id: 'g1', _status: 'deleted', _changed: 'rsvp_status' });
    c.resolve('guests', { id: 'g2', _changed: 'rsvp_status' });
    expect(c.summary().total).toBe(0);
  });

  it('cuenta por tabla y conserva las columnas cambiadas', () => {
    const c = createConflictCollector();
    c.resolve('guests', { id: 'g1', _status: 'updated', _changed: 'rsvp_status,dietary' });
    c.resolve('guests', { id: 'g2', _status: 'created', _changed: 'full_name' });
    c.resolve('events', { id: 'e1', _status: 'updated', _changed: 'guest_count' });

    expect(c.summary()).toEqual({
      total: 3,
      byTable: { guests: 2, events: 1 },
      items: [
        { table: 'guests', id: 'g1', columns: ['rsvp_status', 'dietary'] },
        { table: 'guests', id: 'g2', columns: ['full_name'] },
        { table: 'events', id: 'e1', columns: ['guest_count'] },
      ],
    });
  });

  it('acota el detalle a MAX_CONFLICT_ITEMS pero cuenta el total real', () => {
    const c = createConflictCollector();
    const many = MAX_CONFLICT_ITEMS + 15;
    for (let i = 0; i < many; i += 1) {
      c.resolve('guests', { id: `g${i}`, _status: 'updated', _changed: 'phone' });
    }
    const summary = c.summary();
    expect(summary.total).toBe(many);
    expect(summary.byTable).toEqual({ guests: many });
    expect(summary.items).toHaveLength(MAX_CONFLICT_ITEMS);
  });

  it('tolera entradas corruptas sin lanzar', () => {
    const c = createConflictCollector();
    c.resolve('guests', null);
    c.resolve('guests', 'not-an-object');
    c.resolve('guests', { _status: 'updated', _changed: 'x' }); // sin id
    const summary = c.summary();
    expect(summary.total).toBe(1);
    expect(summary.items[0]).toEqual({ table: 'guests', id: '', columns: ['x'] });
  });

  it('devuelve copias: mutar el resultado no altera el colector', () => {
    const c = createConflictCollector();
    c.resolve('guests', { id: 'g1', _status: 'updated', _changed: 'phone' });
    const first = c.summary();
    first.items[0].columns.push('hacked');
    (first.byTable as Record<string, number>).guests = 999;
    expect(c.summary()).toMatchObject({ total: 1, byTable: { guests: 1 } });
    expect(c.summary().items[0].columns).toEqual(['phone']);
  });
});

describe('normalizeConflictSummary', () => {
  it('valor ausente o corrupto se trata como vacío', () => {
    for (const bad of [null, undefined, 0, 'x', [], true]) {
      expect(normalizeConflictSummary(bad)).toEqual(EMPTY_CONFLICT_SUMMARY);
    }
  });

  it('descarta conteos inválidos y columnas no-string', () => {
    const out = normalizeConflictSummary({
      total: '3',
      byTable: { guests: '2', events: -1, '': 5, providers: 'x' },
      items: [
        { table: 'guests', id: 'g1', columns: ['phone', 7, ''] },
        { table: '', id: 'bad' },
        'nope',
      ],
    });
    expect(out.total).toBe(3);
    expect(out.byTable).toEqual({ guests: 2 });
    expect(out.items).toEqual([{ table: 'guests', id: 'g1', columns: ['phone'] }]);
  });
});

describe('formatConflictSummary', () => {
  it('sin conflictos devuelve cadena vacía', () => {
    expect(formatConflictSummary(null)).toBe('');
    expect(formatConflictSummary(EMPTY_CONFLICT_SUMMARY)).toBe('');
  });

  it('singular y plural, con desglose ordenado por tabla', () => {
    expect(
      formatConflictSummary({
        total: 1,
        byTable: { guests: 1 },
        items: [],
      }),
    ).toBe('1 conflicto resuelto: guests (1)');

    expect(
      formatConflictSummary({
        total: 3,
        byTable: { guests: 2, events: 1 },
        items: [],
      }),
    ).toBe('3 conflictos resueltos: events (1), guests (2)');
  });
});

describe('persistencia', () => {
  it('guarda y lee el resumen; ausente es null', async () => {
    expect(await readConflicts()).toBeNull();

    const summary = {
      total: 2,
      byTable: { guests: 2 },
      items: [
        { table: 'guests', id: 'g1', columns: ['phone'] },
        { table: 'guests', id: 'g2', columns: ['dietary'] },
      ],
    };
    await recordConflicts(summary);
    expect(await readConflicts()).toEqual(summary);
  });

  it('no persiste un resumen vacío', async () => {
    await recordConflicts(EMPTY_CONFLICT_SUMMARY);
    expect(await AsyncStorage.getItem(CONFLICTS_KEY)).toBeNull();
  });

  it('un valor corrupto en disco se lee como null', async () => {
    await AsyncStorage.setItem(CONFLICTS_KEY, '{not json');
    expect(await readConflicts()).toBeNull();
    await AsyncStorage.setItem(CONFLICTS_KEY, JSON.stringify({ total: 0 }));
    expect(await readConflicts()).toBeNull();
  });

  it('la clave está aislada por inquilino', () => {
    expect(TENANT_STORAGE_KEYS).toContain(CONFLICTS_KEY);
  });
});
