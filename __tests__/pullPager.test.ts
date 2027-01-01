import {
  PULL_PAGE_SIZE,
  cappedMaxUpdatedAtMs,
  keysetOf,
  makePullPageSource,
  pullTablePaged,
  seekFilter,
  toSeekTimestamp,
  type PullKeysetCursor,
  type PullPageRequest,
  type PullQueryBuilder,
} from '../src/sync/pullPager';

const row = (id: string, updatedAt: string) => ({ id, updated_at: updatedAt });
const t = (seconds: number) => new Date(Date.UTC(2024, 0, 1, 0, 0, seconds)).toISOString();

/** ¿La fila está estrictamente después del cursor keyset? */
function afterCursor(cursor: PullKeysetCursor, candidate: Record<string, unknown>): boolean {
  const ms = Date.parse(String(candidate.updated_at));
  const at = Date.parse(cursor.updatedAt);
  if (ms !== at) return ms > at;
  return String(candidate.id) > cursor.id;
}

/**
 * Fuente falsa que emula PostgREST: ordena por (updated_at, id), aplica la
 * ventana `sinceMs` y el cursor keyset, y recorta la página (con el tope
 * `maxRows` del servidor).
 *
 * Entiende a propósito las DOS formas de pedir una página: el cursor keyset
 * (`after` + `limit`) y el offset (`from`/`to`). Si alguien vuelve a paginar por
 * offset, la prueba del corrimiento tiene que volver a fallar en vez de quedar
 * ciega; para eso el fake tiene que seguir hablando ese idioma.
 */
function fakeSource(initialRows: Record<string, unknown>[], maxRows = Infinity) {
  let rows = [...initialRows];
  const requests: PullPageRequest[] = [];
  const source = async (table: string, request: PullPageRequest) => {
    expect(table).toBe('guests');
    requests.push(request);
    const ordered = [...rows].sort((a, b) => {
      const byTime = Date.parse(String(a.updated_at)) - Date.parse(String(b.updated_at));
      return byTime !== 0 ? byTime : String(a.id).localeCompare(String(b.id));
    });
    let window =
      request.sinceMs > 0
        ? ordered.filter((r) => Date.parse(String(r.updated_at)) >= request.sinceMs)
        : ordered;
    const after = request.after as PullKeysetCursor | undefined;
    if (after) window = window.filter((r) => afterCursor(after, r));
    // El fake sigue entendiendo el offset (`from`/`to`) aunque el contrato ya no
    // lo declare: así la prueba del corrimiento vuelve a fallar si alguien
    // regresa a paginar por posición.
    const legacy = request as unknown as { from?: number; to?: number };
    const from = typeof legacy.from === 'number' ? legacy.from : 0;
    const to =
      typeof legacy.to === 'number'
        ? legacy.to
        : from + (request.limit ?? window.length) - 1;
    const size = Math.min(to - from + 1, maxRows);
    return window.slice(from, from + Math.max(0, size));
  };
  return { source, requests, setRows: (next: Record<string, unknown>[]) => (rows = next) };
}

describe('pullTablePaged', () => {
  test('una página corta trae todo y termina en la página vacía', async () => {
    const rows = [row('a', t(1)), row('b', t(2))];
    const { source, requests } = fakeSource(rows);
    const result = await pullTablePaged('guests', source, { pageSize: 10 });
    expect(result.rows.map((r) => r.id)).toEqual(['a', 'b']);
    expect(result.pages).toBe(1);
    // La segunda página se pide desde la última fila leída, no desde un offset.
    expect(requests[0].after).toBeNull();
    expect(requests[1].after).toEqual({ updatedAt: t(2), id: 'b' });
    expect(requests[1].limit).toBe(10);
  });

  test('varias páginas continúan desde la última fila leída', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => row(`g${i}`, t(i)));
    const { source, requests } = fakeSource(rows);
    const result = await pullTablePaged('guests', source, { pageSize: 3 });
    expect(result.rows).toHaveLength(7);
    expect(result.pages).toBe(3);
    expect(requests.map((r) => r.after?.id ?? null)).toEqual([null, 'g2', 'g5', 'g6']);
  });

  test('un tope del servidor menor que pageSize no trunca el resultado', async () => {
    // Regresión del defecto real: PostgREST corta en `max-rows` aunque se pida
    // más. Con 7 filas, pageSize 5 y tope 2, un bucle que cortara en la primera
    // página "corta" devolvería 2 filas.
    const rows = Array.from({ length: 7 }, (_, i) => row(`g${i}`, t(i)));
    const { source } = fakeSource(rows, 2);
    const result = await pullTablePaged('guests', source, { pageSize: 5 });
    expect(result.rows.map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });

  test('una fila que cambia entre dos páginas no se salta', async () => {
    // El defecto del offset: la página se define por POSICIÓN. Si `a` (ya
    // leída) se actualiza, el orden (updated_at, id) la manda al final y todas
    // las que estaban detrás corren un lugar hacia atrás: la que quedó en el
    // borde (`c`) no se pide nunca. Su `updated_at` es anterior al cursor
    // nuevo, así que la ventana de solape tampoco la recupera: la fila
    // desaparece del espejo local en silencio.
    const { source, setRows } = fakeSource([
      row('a', t(1)),
      row('b', t(2)),
      row('c', t(3)),
      row('d', t(4)),
    ]);
    let served = 0;
    const drifting = async (table: string, request: PullPageRequest) => {
      served += 1;
      if (served === 2) {
        setRows([row('b', t(2)), row('c', t(3)), row('d', t(4)), row('a', t(9))]);
      }
      return source(table, request);
    };
    const result = await pullTablePaged('guests', drifting, { pageSize: 2 });
    expect(new Set(result.rows.map((r) => r.id))).toEqual(new Set(['a', 'b', 'c', 'd']));
  });

  test('el cursor no usa `last_write_at`: el orden del servidor es por `updated_at`', async () => {
    const rows = [{ id: 'a', updated_at: t(1), last_write_at: t(50) }];
    const { source, requests } = fakeSource(rows);
    await pullTablePaged('guests', source, { pageSize: 1 });
    expect(requests[1].after).toEqual({ updatedAt: t(1), id: 'a' });
  });

  test('propaga el cursor (`sinceMs`) en cada request', async () => {
    const rows = [row('a', '2024-03-01T00:00:00.000Z')];
    const { source, requests } = fakeSource(rows);
    await pullTablePaged('guests', source, { pageSize: 10, sinceMs: 1700000000000 });
    expect(requests[0].sinceMs).toBe(1700000000000);
  });

  test('un error de la fuente aborta y no devuelve un resultado parcial', async () => {
    const rows = Array.from({ length: 4 }, (_, i) => row(`g${i}`, t(i)));
    const { source } = fakeSource(rows);
    let calls = 0;
    const flaky = async (table: string, request: PullPageRequest) => {
      calls += 1;
      if (calls === 2) throw new Error('network');
      return source(table, request);
    };
    await expect(pullTablePaged('guests', flaky, { pageSize: 2 })).rejects.toThrow('network');
  });

  test('una fuente que repite la última fila falla en vez de colgarse', async () => {
    const source = async () => [row('a', '2024-01-01T00:00:00.000Z')];
    await expect(
      pullTablePaged('guests', source, { pageSize: 1, maxPages: 3 }),
    ).rejects.toThrow(/no avanza el cursor/);
  });

  test('una fila sin (updated_at, id) usables falla en vez de cortar el pull', async () => {
    const source = async () => [{ id: 'a' }];
    await expect(pullTablePaged('guests', source, { pageSize: 1 })).rejects.toThrow(
      /no tiene \(updated_at, id\)/,
    );
  });

  test('el tamaño de página por defecto queda por debajo del tope de Supabase', () => {
    expect(PULL_PAGE_SIZE).toBeGreaterThan(0);
    expect(PULL_PAGE_SIZE).toBeLessThanOrEqual(1000);
  });
});

describe('keysetOf / toSeekTimestamp', () => {
  test('conserva los microsegundos que devuelve Postgres', () => {
    // Postgres guarda `…123456`: truncar a milisegundos haría que
    // `updated_at > cursor` volviera a incluir la última fila leída.
    expect(toSeekTimestamp('2024-01-01T00:00:00.123456+00:00')).toBe(
      '2024-01-01T00:00:00.123456Z',
    );
    expect(toSeekTimestamp('2024-01-01T00:00:00.123456Z')).toBe('2024-01-01T00:00:00.123456Z');
    expect(toSeekTimestamp('2024-01-01T00:00:00+00:00')).toBe('2024-01-01T00:00:00Z');
    // Texto de Postgres (`select updated_at` sin PostgREST de por medio).
    expect(toSeekTimestamp('2024-01-01 00:00:00.123456+00')).toBe('2024-01-01T00:00:00.123456Z');
  });

  test('normaliza una zona no-UTC a UTC (a milisegundos, sin perder la fila)', () => {
    expect(toSeekTimestamp('2024-01-01T00:00:00.500-03:00')).toBe('2024-01-01T03:00:00.500Z');
  });

  test('un valor no interpretable no produce cursor', () => {
    expect(toSeekTimestamp(null)).toBeNull();
    expect(toSeekTimestamp('')).toBeNull();
    expect(toSeekTimestamp('no-es-fecha')).toBeNull();
    expect(keysetOf({ id: 'a' })).toBeNull();
    expect(keysetOf({ updated_at: '2024-01-01T00:00:00Z' })).toBeNull();
  });

  test('un `Date` no sirve como cursor: ya perdió los microsegundos', () => {
    // Usarlo repetiría la fila del borde en cada página y, si es la última, el
    // pull no avanzaría. Se rechaza en vez de degradar en silencio.
    expect(toSeekTimestamp(new Date('2024-01-01T00:00:00.123456Z'))).toBeNull();
  });

  test('el filtro keyset compara el par (updated_at, id)', () => {
    expect(seekFilter({ updatedAt: '2024-01-01T00:00:00.123456Z', id: 'abc' })).toBe(
      'updated_at.gt.2024-01-01T00:00:00.123456Z,and(updated_at.eq.2024-01-01T00:00:00.123456Z,id.gt.abc)',
    );
  });
});

describe('cappedMaxUpdatedAtMs', () => {
  const start = Date.parse('2024-06-01T00:00:00.000Z');

  test('toma el mayor updated_at cuando está antes del inicio del pull', () => {
    const rows = [row('a', '2024-05-01T00:00:00.000Z'), row('b', '2024-05-02T00:00:00.000Z')];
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
      or(filter) {
        calls.push(`or:${filter}`);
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

  test('ordena por (updated_at, id) y pide la primera página de la ventana', async () => {
    const { source, calls } = recordingQuery([row('a', '2024-01-01T00:00:00.000Z')]);
    await source('guests', { limit: 500, sinceMs: 0, after: null });
    expect(calls).toEqual([
      'table:guests',
      'select:*',
      'order:updated_at:asc',
      'order:id:asc',
      'range:0-499',
    ]);
  });

  test('filtra por `updated_at >= cursor` solo cuando hay cursor', async () => {
    const { source, calls } = recordingQuery([]);
    await source('events', { limit: 500, sinceMs: 1700000000000, after: null });
    expect(calls).toContain(`gte:updated_at=${new Date(1700000000000).toISOString()}`);
  });

  test('sin cursor no aplica el filtro de ventana (primer sync)', async () => {
    const { source, calls } = recordingQuery([]);
    await source('events', { limit: 500, sinceMs: 0, after: null });
    expect(calls.some((c) => c.startsWith('gte:'))).toBe(false);
    expect(calls.some((c) => c.startsWith('or:'))).toBe(false);
  });

  test('con cursor keyset pide estrictamente lo que sigue, sin offset', async () => {
    const { source, calls } = recordingQuery([]);
    await source('guests', {
      limit: 250,
      sinceMs: 0,
      after: { updatedAt: '2024-01-01T00:00:00.123456Z', id: 'g7' },
    });
    expect(calls).toContain(
      'or:updated_at.gt.2024-01-01T00:00:00.123456Z,and(updated_at.eq.2024-01-01T00:00:00.123456Z,id.gt.g7)',
    );
    // La página arranca en el cursor: el rango nunca salta filas por posición.
    expect(calls).toContain('range:0-249');
  });

  test('propaga el error del servidor en vez de devolver una lista vacía', async () => {
    const { source } = recordingQuery([], { message: 'permission denied', code: '42501' });
    await expect(source('guests', { limit: 10, sinceMs: 0, after: null })).rejects.toEqual({
      message: 'permission denied',
      code: '42501',
    });
  });

  test('un `data: null` se normaliza a lista vacía', async () => {
    const { source, setRows } = recordingQuery([]);
    setRows(null as unknown as Record<string, unknown>[]);
    await expect(source('guests', { limit: 10, sinceMs: 0, after: null })).resolves.toEqual([]);
  });
});
