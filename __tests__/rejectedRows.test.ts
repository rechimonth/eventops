import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DELETED_PAYLOAD_HASH,
  EMPTY_REJECTED_SUMMARY,
  REJECTED_KEY,
  clearRejected,
  createRejectedCollector,
  deletedRejectEntry,
  formatRejectedSummary,
  normalizeRejectedSummary,
  partitionUnchangedRejects,
  payloadHash,
  readRejected,
  recordRejected,
} from '../src/sync/rejectedRows';
import { TENANT_STORAGE_KEYS } from '../src/db/localTenant';
import { isolateFailures, pushRowsBatched } from '../src/sync/pushBatch';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

const NOW = 1_700_000_000_000;
const RLS = { code: '42501', message: 'new row violates row-level security policy' };
const CHECK = { code: '23514', message: 'violates check constraint "budget_tax_rate_fraction"' };
const NETWORK = { message: 'Network request failed' };

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('huella del payload (HITO 86)', () => {
  test('no depende del orden de las claves', () => {
    expect(payloadHash({ a: 1, b: 2 })).toBe(payloadHash({ b: 2, a: 1 }));
  });

  test('cambia cuando cambia un valor: es lo que permite reintentar solo', () => {
    const before = payloadHash({ id: 'g1', tax_rate: 19 });
    const after = payloadHash({ id: 'g1', tax_rate: 0.19 });
    expect(before).not.toBe(after);
  });

  test('ignora las claves en `undefined` (no viajan en el upsert)', () => {
    expect(payloadHash({ id: 'g1', table: undefined })).toBe(payloadHash({ id: 'g1' }));
  });
});

describe('collector de rechazos', () => {
  test('acumula filas con su causa, código y tabla', () => {
    const c = createRejectedCollector();
    c.reject('guests', { id: 'g1', name: 'Ana' }, RLS, NOW);
    c.reject('budget_items', { id: 'b1', tax_rate: 19 }, CHECK, NOW + 5);

    const summary = c.summary();
    expect(summary.total).toBe(2);
    expect(summary.byTable).toEqual({ guests: 1, budget_items: 1 });
    expect(summary.items[0]).toMatchObject({
      table: 'guests',
      id: 'g1',
      kind: 'forbidden',
      code: '42501',
      firstSeenAt: NOW,
      lastSeenAt: NOW,
    });
    expect(summary.items[1]).toMatchObject({ kind: 'conflict', code: '23514' });
    expect(c.rejectedIds()).toEqual({ guests: ['g1'], budget_items: ['b1'] });
  });

  test('la misma fila no se cuenta dos veces y conserva cuándo se vio primero', () => {
    const c = createRejectedCollector();
    c.reject('guests', { id: 'g1', name: 'Ana' }, RLS, NOW);
    c.reject('guests', { id: 'g1', name: 'Ana' }, RLS, NOW + 60_000);

    const summary = c.summary();
    expect(summary.total).toBe(1);
    expect(summary.items[0].firstSeenAt).toBe(NOW);
    expect(summary.items[0].lastSeenAt).toBe(NOW + 60_000);
  });

  test('sin id no se inventa una fila', () => {
    const c = createRejectedCollector();
    c.reject('guests', {}, RLS, NOW);
    expect(c.summary().total).toBe(0);
    expect(c.rejectedIds()).toEqual({});
  });

  test('carry conserva el rechazo previo de una fila no reenviada', () => {
    const c = createRejectedCollector();
    c.carry({
      table: 'guests',
      id: 'g1',
      kind: 'forbidden',
      message: 'RLS',
      firstSeenAt: NOW - 1000,
      lastSeenAt: NOW - 1000,
      payloadHash: payloadHash({ id: 'g1' }),
    });
    expect(c.summary()).toMatchObject({ total: 1, byTable: { guests: 1 } });
    expect(c.rejectedIds()).toEqual({ guests: ['g1'] });
  });
});

describe('partitionUnchangedRejects', () => {
  const rejected = {
    total: 1,
    byTable: { guests: 1 },
    items: [
      {
        table: 'guests',
        id: 'g1',
        kind: 'forbidden',
        message: 'RLS',
        firstSeenAt: NOW,
        lastSeenAt: NOW,
        payloadHash: payloadHash({ id: 'g1', full_name: 'Ana' }),
      },
    ],
  };

  test('una fila rechazada con el mismo payload no se reenvía', () => {
    const result = partitionUnchangedRejects(
      { guests: { created: [{ id: 'g1', full_name: 'Ana' }] } },
      rejected,
    );
    expect(result.changes).toEqual({});
    expect(result.carried).toHaveLength(1);
  });

  test('si el usuario corrigió la fila, vuelve a intentarse sola', () => {
    const result = partitionUnchangedRejects(
      { guests: { created: [{ id: 'g1', full_name: 'Ana María' }] } },
      rejected,
    );
    expect(result.carried).toEqual([]);
    expect(result.changes.guests?.created).toEqual([{ id: 'g1', full_name: 'Ana María' }]);
  });

  test('las filas no rechazadas pasan enteras', () => {
    const result = partitionUnchangedRejects(
      { guests: { created: [{ id: 'g2', full_name: 'Beto' }] } },
      rejected,
    );
    expect(result.carried).toEqual([]);
    expect(result.changes.guests?.created).toEqual([{ id: 'g2', full_name: 'Beto' }]);
  });

  test('un soft delete rechazado tampoco se reenvía', () => {
    const del = {
      total: 1,
      byTable: { guests: 1 },
      items: [
        {
          table: 'guests',
          id: 'g9',
          kind: 'forbidden',
          message: 'RLS',
          firstSeenAt: NOW,
          lastSeenAt: NOW,
          payloadHash: DELETED_PAYLOAD_HASH,
        },
      ],
    };
    const result = partitionUnchangedRejects({ guests: { deleted: ['g9'] } }, del);
    expect(result.changes).toEqual({});
    expect(result.carried).toHaveLength(1);
  });

  test('sin rechazos previos no toca el cambio', () => {
    const changes = { guests: { created: [{ id: 'g1' }], deleted: ['g2'] } };
    expect(partitionUnchangedRejects(changes, null)).toEqual({ changes, carried: [] });
  });

  test('descarta tablas que quedan vacías (no se piden upserts vacíos)', () => {
    const result = partitionUnchangedRejects(
      { guests: { created: [{ id: 'g1', full_name: 'Ana' }], deleted: [] }, events: {} },
      rejected,
    );
    expect(Object.keys(result.changes)).toEqual([]);
  });
});

describe('normalización y texto del resumen', () => {
  test('un JSON corrupto equivale a "sin rechazos"', () => {
    expect(normalizeRejectedSummary(null)).toEqual(EMPTY_REJECTED_SUMMARY);
    expect(normalizeRejectedSummary({ items: 'nope' }).total).toBe(0);
    expect(normalizeRejectedSummary({ items: [{ table: 'guests' }] }).total).toBe(0);
  });

  test('conserva el total real aunque el detalle esté acotado', () => {
    const raw = {
      total: 80,
      byTable: { guests: 80 },
      items: [
        {
          table: 'guests',
          id: 'g1',
          kind: 'forbidden',
          message: 'RLS',
          firstSeenAt: NOW,
          lastSeenAt: NOW,
          payloadHash: 'abcd1234',
        },
      ],
    };
    const summary = normalizeRejectedSummary(raw);
    expect(summary.total).toBe(80);
    expect(summary.byTable).toEqual({ guests: 80 });
    expect(summary.items).toHaveLength(1);
  });

  test('singular, plural y vacío', () => {
    expect(
      formatRejectedSummary({
        total: 1,
        byTable: { guests: 1 },
        items: [],
      }),
    ).toBe('1 cambio rechazado: guests (1)');
    expect(formatRejectedSummary({ total: 0, byTable: {}, items: [] })).toBe('');
    expect(formatRejectedSummary(EMPTY_REJECTED_SUMMARY)).toBe('');
  });
});

describe('persistencia del registro', () => {
  test('el ciclo guardar/leer conserva tabla, id y causa (nunca valores)', async () => {
    const c = createRejectedCollector();
    c.reject('guests', { id: 'g1', full_name: 'Ana', phone: '+54911' }, RLS, NOW);
    await recordRejected(c.summary());

    const stored = await AsyncStorage.getItem(REJECTED_KEY);
    expect(stored).not.toBeNull();
    expect(stored).not.toContain('Ana');
    expect(stored).not.toContain('+54911');

    const read = await readRejected();
    expect(read?.total).toBe(1);
    expect(read?.items[0]).toMatchObject({ table: 'guests', id: 'g1', kind: 'forbidden' });
  });

  test('un resumen vacío borra el aviso en vez de dejarlo pegado', async () => {
    const c = createRejectedCollector();
    c.reject('guests', { id: 'g1' }, RLS, NOW);
    await recordRejected(c.summary());
    expect(await readRejected()).not.toBeNull();

    await recordRejected({ total: 0, byTable: {}, items: [] });
    expect(await AsyncStorage.getItem(REJECTED_KEY)).toBeNull();
    expect(await readRejected()).toBeNull();
  });

  test('clearRejected olvida el registro para que se reintente', async () => {
    const c = createRejectedCollector();
    c.reject('guests', { id: 'g1' }, RLS, NOW);
    await recordRejected(c.summary());

    await clearRejected();
    expect(await readRejected()).toBeNull();
  });

  test('un disco roto no rompe ni la lectura ni la escritura', async () => {
    await AsyncStorage.setItem(REJECTED_KEY, '{esto no es json');
    expect(await readRejected()).toBeNull();
    await expect(recordRejected(EMPTY_REJECTED_SUMMARY)).resolves.toBeUndefined();
  });

  test('el registro pertenece al inquilino: se purga al cambiar de usuario', () => {
    expect(TENANT_STORAGE_KEYS).toContain(REJECTED_KEY);
  });

  test('el rechazo de un soft delete tiene huella fija y causa', () => {
    const entry = deletedRejectEntry('guests', 'g1', RLS, NOW);
    expect(entry).toMatchObject({
      table: 'guests',
      id: 'g1',
      kind: 'forbidden',
      payloadHash: DELETED_PAYLOAD_HASH,
      firstSeenAt: NOW,
    });
  });
});

describe('aislamiento de la fila veneno en el lote (HITO 86)', () => {
  test('un lote con una fila mala guarda las buenas y aísla la culpable', async () => {
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    const attempts: string[][] = [];

    const result = await isolateFailures(rows, async (subset) => {
      attempts.push(subset.map((r) => r.id));
      return subset.some((r) => r.id === 'c') ? RLS : null;
    });

    expect(result.accepted.map((r) => r.id)).toEqual(['a', 'b', 'd']);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ item: { id: 'c' }, error: RLS });
    // Bisección: no se prueba fila por fila cuando hay varias.
    expect(attempts.length).toBeLessThan(rows.length + 2);
  });

  test('un camino feliz es un solo request', async () => {
    let attempts = 0;
    const result = await isolateFailures([{ id: 'a' }, { id: 'b' }], async () => {
      attempts += 1;
      return null;
    });
    expect(attempts).toBe(1);
    expect(result.accepted).toHaveLength(2);
  });

  test('un error reintentable no se aísla: se relanza para reintentar el lote', async () => {
    await expect(isolateFailures([{ id: 'a' }], async () => NETWORK)).rejects.toBe(NETWORK);
  });

  test('pushRowsBatched sigue guardando el resto de la tabla', async () => {
    const sent: string[][] = [];
    const client = {
      upsert: async (_table: string, batch: any[]) => {
        sent.push(batch.map((r) => r.id));
        return { error: batch.some((r) => r.id === 'g2') ? RLS : null };
      },
    };
    const rejected: string[] = [];

    const result = await pushRowsBatched(
      client as never,
      'guests',
      [
        { id: 'g1', event_id: 'e1' },
        { id: 'g2', event_id: 'e1' },
        { id: 'g3', event_id: 'e1' },
      ],
      {
        now: '2026-12-27T00:00:00.000Z',
        onRejected: (_table, row) => void rejected.push(String(row.id)),
      },
    );

    expect(result).toMatchObject({ pushed: 2, rejected: 1 });
    expect(rejected).toEqual(['g2']);
    // g1 y g3 sí llegaron al servidor; g2 se aisló sin bloquear a los demás.
    const acceptedIds = sent.filter((batch) => !batch.includes('g2')).flat();
    expect(acceptedIds.sort()).toEqual(['g1', 'g3']);
  });
});
