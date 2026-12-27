// HITO 79: barrido paginado de `/v1/payments/search`.
//
// La conciliación del HITO 77 pedía una sola página (50 por defecto): un evento
// con más de 100 cobros dejaba pagos fuera de la revisión sin decirlo. Acá se
// fija el contrato del barrido: recorre por `offset`, deduplica, acumula
// descartes, corta por `total` o por página corta, y cuando llega a su techo lo
// declara con `truncated` en vez de fingir una revisión completa.

import {
  searchAllMercadoPagoPayments,
  searchMercadoPagoPayments,
} from '../functions/mercadopagoClient';

const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';

const payment = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'approved',
  status_detail: 'accredited',
  transaction_amount: 1500,
  currency_id: 'ars',
  external_reference: EVENT_ID,
  live_mode: false,
  date_last_updated: '2026-12-26T01:00:00.000Z',
  ...over,
});

type StubResponse = { ok: boolean; status?: number; json: () => Promise<unknown> };

const response = (body: unknown, status = 200): StubResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const offsetOf = (url: string): number => {
  const match = /[?&]offset=(-?\d+)/.exec(url);
  return match ? Number(match[1]) : -1;
};

const limitOf = (url: string): number => {
  const match = /[?&]limit=(-?\d+)/.exec(url);
  return match ? Number(match[1]) : -1;
};

/** `fetch` falso que responde por `offset` y anota las URLs pedidas. */
function pagedFetch(pages: Record<number, StubResponse | Error>) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    const page = pages[offsetOf(url)];
    if (!page) throw new Error(`offset inesperado en ${url}`);
    if (page instanceof Error) throw page;
    return page;
  }) as unknown as typeof fetch;
  return { fetchImpl, urls };
}

const ids = (from: number, count: number): string[] =>
  Array.from({ length: count }, (_, i) => String(1000 + from + i));

describe('searchMercadoPagoPayments: offset', () => {
  it('manda offset=0 por defecto y acepta uno explícito', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: [] }),
      40: response({ results: [] }),
    });
    await searchMercadoPagoPayments({ externalReference: EVENT_ID, accessToken: 't', fetchImpl });
    await searchMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      offset: 40,
    });
    expect(offsetOf(urls[0])).toBe(0);
    expect(offsetOf(urls[1])).toBe(40);
  });

  it('acota un offset negativo o no finito a 0', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: [] }),
    });
    for (const offset of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await searchMercadoPagoPayments({
        externalReference: EVENT_ID,
        accessToken: 't',
        fetchImpl,
        offset,
      });
      expect(res.ok).toBe(true);
    }
    expect(urls.map(offsetOf)).toEqual([0, 0, 0]);
  });
});

describe('searchAllMercadoPagoPayments', () => {
  it('sin token no toca la red', async () => {
    let called = false;
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: '  ',
      fetchImpl: (async () => {
        called = true;
        return response({ results: [] });
      }) as unknown as typeof fetch,
    });
    expect(res).toEqual({ ok: false, reason: 'missing_token' });
    expect(called).toBe(false);
  });

  it('rechaza un external_reference que no es uuid sin tocar la red', async () => {
    const res = await searchAllMercadoPagoPayments({
      externalReference: 'evento-1',
      accessToken: 't',
      fetchImpl: (async () => response({ results: [] })) as unknown as typeof fetch,
    });
    expect(res).toEqual({ ok: false, reason: 'invalid_external_reference' });
  });

  it('recorre todas las páginas hasta una corta', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 5 } }),
      2: response({ results: ids(2, 2).map((id) => payment(id)), paging: { total: 5 } }),
      4: response({ results: [payment('1004')], paging: { total: 5 } }),
    });

    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
    });

    expect(res).toMatchObject({ ok: true, skipped: 0, total: 5, truncated: false });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments.map((p) => p.id)).toEqual(['1000', '1001', '1002', '1003', '1004']);
    expect(urls.map(offsetOf)).toEqual([0, 2, 4]);
    expect(urls.map(limitOf)).toEqual([2, 2, 2]);
  });

  it('una sola página vacía termina sin truncar', async () => {
    const { fetchImpl, urls } = pagedFetch({ 0: response({ results: [] }) });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 100,
    });
    expect(res).toEqual({
      ok: true,
      payments: [],
      skipped: 0,
      total: null,
      truncated: false,
      nextOffset: 0,
    });
    expect(urls).toHaveLength(1);
  });

  it('para cuando la página completa el total anunciado', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: ids(0, 3).map((id) => payment(id)), paging: { total: 3 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 3,
    });
    expect(res).toMatchObject({ ok: true, total: 3, truncated: false });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments).toHaveLength(3);
    expect(urls).toHaveLength(1);
  });

  it('deduplica ids repetidos entre páginas (fila actualizada durante el barrido)', async () => {
    const { fetchImpl } = pagedFetch({
      0: response({ results: [payment('1'), payment('2')], paging: { total: 4 } }),
      2: response({ results: [payment('2'), payment('3')], paging: { total: 4 } }),
      4: response({ results: [], paging: { total: 4 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
    });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments.map((p) => p.id)).toEqual(['1', '2', '3']);
    expect(res.truncated).toBe(false);
  });

  it('acumula los ilegibles de todas las páginas', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({
        results: [payment('1'), payment('no-es-id'), payment('2')],
        paging: { total: 4 },
      }),
      3: response({ results: [payment('3'), payment('')], paging: { total: 4 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 3,
    });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments.map((p) => p.id)).toEqual(['1', '2', '3']);
    expect(res.skipped).toBe(2);
    // Las filas corruptas ocupan lugar: la segunda página arranca en 3, no en 2.
    expect(urls.map(offsetOf)).toEqual([0, 3]);
  });

  it('una página llena sólo de corruptos también avanza', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: [payment('x'), payment('y')], paging: { total: 3 } }),
      2: response({ results: [payment('7')], paging: { total: 3 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
    });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments.map((p) => p.id)).toEqual(['7']);
    expect(res.skipped).toBe(2);
    expect(urls.map(offsetOf)).toEqual([0, 2]);
  });

  it('si una página posterior falla, no devuelve una lista parcial', async () => {
    const { fetchImpl } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 4 } }),
      2: response({ message: 'boom' }, 500),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
    });
    expect(res).toEqual({ ok: false, reason: 'upstream_error' });
  });

  it('un timeout en una página posterior aborta el barrido', async () => {
    const { fetchImpl } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 4 } }),
      2: Object.assign(new Error('aborted'), { name: 'AbortError' }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
    });
    expect(res).toEqual({ ok: false, reason: 'timeout' });
  });

  it('al llegar al techo devuelve lo recorrido y lo declara truncado', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 6 } }),
      2: response({ results: ids(2, 2).map((id) => payment(id)), paging: { total: 6 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
      maxPayments: 4,
    });
    expect(res).toMatchObject({ ok: true, total: 6, truncated: true });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments).toHaveLength(4);
    expect(urls.map(offsetOf)).toEqual([0, 2]);
  });

  it('un techo menor que la página hace al menos una página completa', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 10 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
      maxPayments: 1,
    });
    expect(res).toMatchObject({ ok: true, truncated: true });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments).toHaveLength(2);
    expect(urls).toHaveLength(1);
  });

  it('acota pageSize a 1..100', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: [], paging: { total: 0 } }),
    });
    await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 5000,
    });
    await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 0,
    });
    expect(limitOf(urls[0])).toBe(100);
    expect(limitOf(urls[1])).toBe(1);
  });

  it('un pageSize no finito usa la página máxima', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: [], paging: { total: 0 } }),
    });
    await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: Number.NaN,
    });
    expect(limitOf(urls[0])).toBe(100);
  });
});

describe('searchAllMercadoPagoPayments: continuación (HITO 83)', () => {
  it('continúa desde el offset guardado y relee la cabecera', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 6 } }),
      4: response({ results: ids(4, 2).map((id) => payment(id)), paging: { total: 6 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
      startOffset: 4,
    });
    expect(urls.map(offsetOf)).toEqual([0, 4]);
    expect(res).toMatchObject({ ok: true, truncated: false, nextOffset: 0, total: 6 });
    if (!res.ok) throw new Error('expected ok');
    // La cabecera se revisa igual: un pago nuevo entra al principio del listado.
    expect(res.payments.map((p) => p.id)).toEqual(['1000', '1001', '1004', '1005']);
  });

  it('al cortar por el techo dice dónde seguir', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 10 } }),
      2: response({ results: ids(2, 2).map((id) => payment(id)), paging: { total: 10 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
      maxPayments: 4,
    });
    expect(urls.map(offsetOf)).toEqual([0, 2]);
    expect(res).toMatchObject({ ok: true, truncated: true, nextOffset: 4 });
  });

  it('el techo cuenta filas desde el cursor, no desde la cabecera', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 10 } }),
      4: response({ results: ids(4, 2).map((id) => payment(id)), paging: { total: 10 } }),
      6: response({ results: ids(6, 2).map((id) => payment(id)), paging: { total: 10 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
      maxPayments: 4,
      startOffset: 4,
    });
    expect(urls.map(offsetOf)).toEqual([0, 4, 6]);
    expect(res).toMatchObject({ ok: true, truncated: true, nextOffset: 8 });
  });

  it('un cursor más allá del final termina y reinicia', async () => {
    const { fetchImpl, urls } = pagedFetch({
      0: response({ results: ids(0, 2).map((id) => payment(id)), paging: { total: 6 } }),
      8: response({ results: [], paging: { total: 6 } }),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
      startOffset: 8,
    });
    expect(urls.map(offsetOf)).toEqual([0, 8]);
    expect(res).toMatchObject({ ok: true, truncated: false, nextOffset: 0, total: 6 });
  });

  it('un startOffset inválido arranca en 0 sin pedir la cabecera dos veces', async () => {
    for (const startOffset of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { fetchImpl, urls } = pagedFetch({
        0: response({ results: [], paging: { total: 0 } }),
      });
      const res = await searchAllMercadoPagoPayments({
        externalReference: EVENT_ID,
        accessToken: 't',
        fetchImpl,
        pageSize: 2,
        startOffset,
      });
      expect(urls.map(offsetOf)).toEqual([0]);
      expect(res).toMatchObject({ ok: true, nextOffset: 0 });
    }
  });

  it('un fallo en la cabecera aborta la continuación', async () => {
    const { fetchImpl } = pagedFetch({
      0: new Error('boom'),
    });
    const res = await searchAllMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl,
      pageSize: 2,
      startOffset: 4,
    });
    expect(res).toEqual({ ok: false, reason: 'upstream_error' });
  });
});
