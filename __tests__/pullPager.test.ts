import {
  PULL_PAGE_SIZE,
  cappedMaxUpdatedAtMs,
  makePullPageSource,
  pullTablePaged,
  type PullPageRequest,
  type PullQueryBuilder,
} from '../src/sync/pullPager';

const row = (id: string, updatedAt: string) => ({ id, updated_at: updatedAt });

/**
 * Fuente falsa que emula PostgREST: ordena por (updated_at, id), aplica el
 * filtro `sinceMs` y recorta la página al tope `maxRows` del servidor.
 */
function fakeSource(rows: Record<string, unknown>[], maxRows = Infinity) {
  const requests: PullPageRequest[] = [];
  const source = async (table: string, request: PullPageRequest) => {
    expect(table).toBe('guests');
    requests.push(request);
    const ordered = [...rows].sort((a, b) => {
      const byTime = Date.parse(String(a.updated_at)) - Date.parse(String(b.updated_at));
      return byTime !== 0 ? byTime : String(a.id).localeCompare(String(b.id));
    });
    const window =
      request.sinceMs > 0
        ? ordered.filter((r) => Date.parse(String(r.updated_at)) >= request.sinceMs)
        : ordered;
    const size = Math.min(request.to - request.from + 1, maxRows);
    return window.slice(request.from, request.from + Math.max(0, size));
  };
  return { source, requests };
}

describe('pullTablePaged', () => {
  test('una página corta trae todo y termina en la página vacía', async () => {
    const rows = [row('a', '2024-01-01T00:00:00.000Z'), row('b', '2024-01-02T00:00:00.000Z')];
    const { source, requests } = fakeSource(rows);
    const result = await pullTablePaged('guests', source, { pageSize: 10 });
    expect(result.rows.map((r) => r.id)).toEqual(['a', 'b']);
    expect(result.pages).toBe(1);
    expect(requests).toEqual([
      { from: 0, to: 9, sinceMs: 0 },
      { from: 2, to: 11, sinceMs: 0 },
    ]);
  });

  test('varias páginas se piden con offsets contiguos', async () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      row(`g${i}`, new Date(Date.UTC(2024, 0, 1, 0, i)).toISOString()),
    );
    const { source, requests } = fakeSource(rows);
    const result = await pullTablePaged('guests', source, { pageSize: 3 });
    expect(result.rows).toHaveLength(7);
    expect(result.pages).toBe(3);
    expect(requests.map((r) => r.from)).toEqual([0, 3, 6, 7]);
  });

  test('un tope del servidor menor que pageSize no trunca el resultado', async () => {
    // Regresión del defecto real: PostgREST corta en `max-rows` aunque se pida
    // más. Con 7 filas, pageSize 5 y tope 2, un bucle que cortara en la primera
    // página "corta" devolvería 2 filas.
    const rows = Array.from({ length: 7 }, (_, i) =>
      row(`g${i}`, new Date(Date.UTC(2024, 0, 1, 0, i)).toISOString()),
    );
    const { source, requests } = fakeSource(rows, 2);
    const result = await pullTablePaged('guests', source, { pageSize: 5 });
    expect(result.rows.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(requests.map((r) => r.from)).toEqual([0, 2, 4, 6, 7]);
  });

  test('propaga el cursor (`sinceMs`) en cada request', async () => {
    const rows = [row('a', '2024-03-01T00:00:00.000Z')];
    const { source, requests } = fakeSource(rows);
    await pullTablePaged('guests', source, { pageSize: 10, sinceMs: 1700000000000 });
    expect(requests[0].sinceMs).toBe(1700000000000);
  });

  test('un error de la fuente aborta y no devuelve un resultado parcial', async () => {
    const rows = Array.from({ length: 4 }, (_, i) =>
      row(`g${i}`, new Date(Date.UTC(2024, 0, 1, 0, i)).toISOString()),
    );
    const { source } = fakeSource(rows);
    let calls = 0;
    const flaky = async (table: string, request: PullPageRequest) => {
      calls += 1;
      if (calls === 2) throw new Error('network');
      return source(table, request);
    };
    await expect(pullTablePaged('guests', flaky, { pageSize: 2 })).rejects.toThrow('network');
  });

  test('una fuente que no avanza el offset falla en vez de colgarse', async () => {
    const source = async () => [row('a', '2024-01-01T00:00:00.000Z')];
    await expect(
      pullTablePaged('guests', source, { pageSize: 1, maxPages: 3 }),
    ).rejects.toThrow(/superó 3 páginas/);
  });

  test('el tamaño de página por defecto queda por debajo del tope de Supabase', () => {
    expect(PULL_PAGE_SIZE).toBeGreaterThan(0);
    expect(PULL_PAGE_SIZE).toBeLessThanOrEqual(1000);
  });
});

describe('cappedMaxUpdatedAtMs', () => {
  const start = Date.parse('2024-06-01T00:00:00.000Z');

  test('toma el mayor updated_at cuando está antes del inicio del pull', () => {
    const rows = [
      row('a', '2024-05-01T00:00:00.000Z'),
      row('b', '2024-05-02T00:00:00.000Z'),
    ];
    expect(cappedMaxUpdatedAtMs(rows, start)).toBe(Date.parse('2024-05-02T00:00:00.000Z'));
  });

  test('no avanza más allá del inicio del pull (fila escrita durante el pull)', () => {
    const rows = [row('a', '2024-06-02T00:00:00.000Z')];
    expect(cappedMaxUpdatedAtMs(rows, start)).toBe(start);
  });

  test('sin filas devuelve 0', () => {
    expect(cappedMaxUpdatedAtMs([], start)).toBe(0);
  });
});

describe('makePullPageSource (forma real de la consulta)', () => {
  // Builder falso que registra la cadena exacta que arma el pull.
  function recordingQuery(rows: Record<string, unknown>[], error: unknown = null) {
    const calls: string[] = [];
    let response = rows;
    const builder: PullQueryBuilder = {
      gte(column, value) {
        calls.push(`gte:${column}=${value}`);
        return builder;
      },
      order(column, options) {
        calls.push(`order:${column}:${options.ascending ? 'asc' : 'desc'}`);
        return builder;
      },
      range(from, to) {
        calls.push(`range:${from}-${to}`);
        return Promise.resolve({ data: response, error });
      },
    };
    const source = makePullPageSource((table) => {
      calls.push(`table:${table}`);
      return {
        select(columns) {
          calls.push(`select:${columns}`);
          return builder;
        },
      };
    });
    return { source, calls, setRows: (next: Record<string, unknown>[]) => (response = next) };
  }

  test('ordena por (updated_at, id) y pide la ventana por rango', async () => {
    const { source, calls } = recordingQuery([row('a', '2024-01-01T00:00:00.000Z')]);
    await source('guests', { from: 500, to: 999, sinceMs: 0 });
    expect(calls).toEqual([
      'table:guests',
      'select:*',
      'order:updated_at:asc',
      'order:id:asc',
      'range:500-999',
    ]);
  });

  test('filtra por `updated_at >= cursor` solo cuando hay cursor', async () => {
    const { source, calls } = recordingQuery([]);
    await source('events', { from: 0, to: 499, sinceMs: 1700000000000 });
    expect(calls).toContain(`gte:updated_at=${new Date(1700000000000).toISOString()}`);
  });

  test('sin cursor no aplica el filtro de ventana (primer sync)', async () => {
    const { source, calls } = recordingQuery([]);
    await source('events', { from: 0, to: 499, sinceMs: 0 });
    expect(calls.some((c) => c.startsWith('gte:'))).toBe(false);
  });

  test('propaga el error del servidor en vez de devolver una lista vacía', async () => {
    const { source } = recordingQuery([], { message: 'permission denied', code: '42501' });
    await expect(source('guests', { from: 0, to: 9, sinceMs: 0 })).rejects.toEqual({
      message: 'permission denied',
      code: '42501',
    });
  });

  test('un `data: null` se normaliza a lista vacía', async () => {
    const { source, setRows } = recordingQuery([]);
    setRows(null as unknown as Record<string, unknown>[]);
    await expect(source('guests', { from: 0, to: 9, sinceMs: 0 })).resolves.toEqual([]);
  });
});
