// HITO 77: reconciliar cobros perdidos.
//
// Dos capas sin red real:
// - `parseMercadoPagoPaymentSearch` (puro): un resultado corrupto se descarta y
//   se cuenta, nunca se inventa un pago;
// - `searchMercadoPagoPayments` con `fetch` inyectado: URL acotada por
//   `external_reference`, token por header y vocabulario de fallos.

import { parseMercadoPagoPaymentSearch } from '../functions/mercadopagoPayment';
import { searchMercadoPagoPayments } from '../functions/mercadopagoClient';

const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';

const payment = (over: Record<string, unknown> = {}) => ({
  id: '700100200300',
  status: 'approved',
  status_detail: 'accredited',
  transaction_amount: 1500.5,
  currency_id: 'ars',
  external_reference: EVENT_ID,
  live_mode: false,
  date_last_updated: '2026-12-26T01:00:00.000Z',
  ...over,
});

describe('parseMercadoPagoPaymentSearch (puro)', () => {
  it('normaliza los resultados válidos y cuenta los corruptos', () => {
    const res = parseMercadoPagoPaymentSearch({
      results: [payment(), payment({ id: 'not-a-number' }), payment({ id: '9001', status: 'pending' })],
      paging: { total: 2 },
    });
    expect(res).toMatchObject({ ok: true, skipped: 1, total: 2 });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments.map((p) => p.id)).toEqual(['700100200300', '9001']);
    expect(res.payments[0].currency).toBe('ARS');
    expect(res.payments[1].status).toBe('pending');
  });

  it('un array vacío es una conciliación válida sin pagos', () => {
    expect(parseMercadoPagoPaymentSearch({ results: [] })).toEqual({
      ok: true,
      payments: [],
      skipped: 0,
      total: null,
    });
  });

  it('rechaza un cuerpo sin `results` array', () => {
    for (const raw of [null, undefined, [], 'x', {}, { results: null }, { results: {} }]) {
      expect(parseMercadoPagoPaymentSearch(raw)).toEqual({ ok: false, reason: 'invalid_body' });
    }
  });

  it('`total` sólo se toma si es un entero ≥ 0', () => {
    const t = (total: unknown) =>
      parseMercadoPagoPaymentSearch({ results: [], paging: { total } });
    expect(t(5)).toMatchObject({ ok: true, total: 5 });
    expect(t(0)).toMatchObject({ ok: true, total: 0 });
    expect(t(-1)).toMatchObject({ ok: true, total: null });
    expect(t(1.5)).toMatchObject({ ok: true, total: null });
    expect(t('7')).toMatchObject({ ok: true, total: null });
  });
});

type StubResponse = { ok: boolean; status?: number; json: () => Promise<unknown> };

const response = (body: unknown, status = 200): StubResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('searchMercadoPagoPayments (fetch inyectado)', () => {
  it('sin token no toca la red', async () => {
    let called = false;
    const res = await searchMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: '   ',
      fetchImpl: (async () => {
        called = true;
        return response({ results: [] });
      }) as any,
    });
    expect(res).toEqual({ ok: false, reason: 'missing_token' });
    expect(called).toBe(false);
  });

  it('rechaza un external_reference que no es uuid sin tocar la red', async () => {
    let called = false;
    const res = await searchMercadoPagoPayments({
      externalReference: 'evento-1',
      accessToken: 'token',
      fetchImpl: (async () => {
        called = true;
        return response({ results: [] });
      }) as any,
    });
    expect(res).toEqual({ ok: false, reason: 'invalid_external_reference' });
    expect(called).toBe(false);
  });

  it('consulta por external_reference, ordena por fecha y manda el token', async () => {
    let capturedUrl = '';
    let capturedInit: any;
    const res = await searchMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 'secret-token',
      fetchImpl: (async (url: string, init: any) => {
        capturedUrl = url;
        capturedInit = init;
        return response({ results: [payment()], paging: { total: 1 } });
      }) as any,
    });

    expect(res).toMatchObject({ ok: true, skipped: 0, total: 1 });
    if (!res.ok) throw new Error('expected ok');
    expect(res.payments).toHaveLength(1);
    expect(capturedUrl).toContain('/v1/payments/search?');
    expect(capturedUrl).toContain(`external_reference=${EVENT_ID}`);
    expect(capturedUrl).toContain('sort=date_last_updated');
    expect(capturedUrl).toContain('criteria=desc');
    expect(capturedUrl).toContain('limit=50');
    expect(capturedInit.method).toBe('GET');
    expect(capturedInit.headers.Authorization).toBe('Bearer secret-token');
  });

  it('acota el límite entre 1 y 100', async () => {
    const urls: string[] = [];
    const run = (limit: number) =>
      searchMercadoPagoPayments({
        externalReference: EVENT_ID,
        accessToken: 't',
        limit,
        fetchImpl: (async (url: string) => {
          urls.push(url);
          return response({ results: [] });
        }) as any,
      });
    await run(0);
    await run(500);
    expect(urls[0]).toContain('limit=1');
    expect(urls[1]).toContain('limit=100');
  });

  it('un upstream caído es transitorio (upstream_error)', async () => {
    for (const status of [401, 404, 500, 503]) {
      const res = await searchMercadoPagoPayments({
        externalReference: EVENT_ID,
        accessToken: 't',
        fetchImpl: (async () => response({}, status)) as any,
      });
      expect(res).toEqual({ ok: false, reason: 'upstream_error' });
    }
  });

  it('un JSON ilegible o un cuerpo sin `results` es invalid_response', async () => {
    const badJson = await searchMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('not json');
        },
      })) as any,
    });
    expect(badJson).toEqual({ ok: false, reason: 'invalid_response' });

    const noResults = await searchMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl: (async () => response({ paging: {} })) as any,
    });
    expect(noResults).toEqual({ ok: false, reason: 'invalid_response' });
  });

  it('distingue el timeout del error de red', async () => {
    const aborted = await searchMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl: (async () => {
        const e = new Error('aborted');
        (e as any).name = 'AbortError';
        throw e;
      }) as any,
    });
    expect(aborted).toEqual({ ok: false, reason: 'timeout' });

    const network = await searchMercadoPagoPayments({
      externalReference: EVENT_ID,
      accessToken: 't',
      fetchImpl: (async () => {
        throw new Error('ECONNRESET');
      }) as any,
    });
    expect(network).toEqual({ ok: false, reason: 'upstream_error' });
  });
});
