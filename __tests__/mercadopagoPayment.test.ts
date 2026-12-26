// HITO 72: el webhook deja de ser un acuse de recibo.
//
// Cubre tres capas: la normalización pura (tópico, validación del recurso y
// vocabulario cerrado de estados), el cliente HTTP contra la API de Mercado
// Pago (con `fetch` falso: no hay credenciales reales en este sandbox) y la
// ruta real, donde se comprueba el contrato de reintento: lo transitorio
// devuelve 503 y libera la marca de entrega; lo terminal acusa recibo.

import http from 'http';
import { AddressInfo } from 'net';
import {
  buildManifest,
  signManifest,
} from '../functions/webhookSignature';
import {
  normalisePaymentStatus,
  parseMercadoPagoPayment,
  parsePaymentNotification,
  toRecordPaymentArgs,
  PAYMENT_STATUSES,
  type NormalisedPayment,
} from '../functions/mercadopagoPayment';
import { fetchMercadoPagoPayment, isRetryablePaymentFailure } from '../functions/mercadopagoClient';
import { createApp, type AppDeps } from '../functions/app';

const SECRET = 'clave-de-firma-de-la-aplicacion';
const TS = 1704908010;
const DATA_ID = '123456789';
const RID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function signatureHeader(opts: { ts?: number; dataId?: string; requestId?: string } = {}): string {
  const ts = String(opts.ts ?? TS);
  const manifest = buildManifest('dataId' in opts ? opts.dataId : DATA_ID, opts.requestId ?? RID, ts);
  return `ts=${ts},v1=${signManifest(SECRET, manifest)}`;
}

const paymentBody = (overrides: Record<string, unknown> = {}) => ({
  id: Number(DATA_ID),
  status: 'approved',
  status_detail: 'accredited',
  transaction_amount: 1500.5,
  currency_id: 'ars',
  external_reference: null,
  live_mode: false,
  date_last_updated: '2026-12-26T01:00:00.000-03:00',
  ...overrides,
});

describe('parsePaymentNotification', () => {
  it('lee el formato vigente (type + data.id en la query)', () => {
    expect(parsePaymentNotification({ query: { type: 'payment', 'data.id': '123' } })).toEqual({
      topic: 'payment',
      dataId: '123',
    });
  });

  it('acepta el formato IPN heredado (topic + id)', () => {
    expect(parsePaymentNotification({ query: { topic: 'payment', id: '987' } })).toEqual({
      topic: 'payment',
      dataId: '987',
    });
  });

  it('acepta `data` anidado y el cuerpo como respaldo', () => {
    expect(parsePaymentNotification({ query: { type: 'payment', data: { id: 55 } } })).toEqual({
      topic: 'payment',
      dataId: '55',
    });
    expect(
      parsePaymentNotification({ query: {}, body: { type: 'payment', data: { id: 77 } } }),
    ).toEqual({ topic: 'payment', dataId: '77' });
  });

  it('normaliza mayúsculas y espacios del tópico', () => {
    expect(parsePaymentNotification({ query: { type: '  PAYMENT ' } })).toEqual({ topic: 'payment' });
  });

  it('separa otros tópicos y la notificación sin tópico', () => {
    expect(parsePaymentNotification({ query: { type: 'merchant_order', id: '1' } })).toEqual({
      topic: 'other',
      rawTopic: 'merchant_order',
    });
    expect(parsePaymentNotification({ query: {}, body: null })).toEqual({ topic: 'missing' });
  });
});

describe('parseMercadoPagoPayment', () => {
  it('normaliza un pago completo', () => {
    expect(parseMercadoPagoPayment(paymentBody())).toEqual({
      ok: true,
      payment: {
        id: DATA_ID,
        status: 'approved',
        statusDetail: 'accredited',
        externalReference: null,
        amount: 1500.5,
        currency: 'ARS',
        liveMode: false,
        lastUpdated: '2026-12-26T04:00:00.000Z',
      },
    });
  });

  it('redondea el importe a dos decimales (numeric(12,2))', () => {
    const parsed = parseMercadoPagoPayment(paymentBody({ transaction_amount: 10.005 }));
    expect(parsed.ok && parsed.payment.amount).toBe(10.01);
  });

  it('rechaza un cuerpo que no es objeto', () => {
    for (const raw of [null, undefined, 'x', 42, []]) {
      expect(parseMercadoPagoPayment(raw)).toEqual({ ok: false, reason: 'invalid_body' });
    }
  });

  it('rechaza un id ausente o no numérico', () => {
    expect(parseMercadoPagoPayment(paymentBody({ id: undefined }))).toEqual({
      ok: false,
      reason: 'invalid_id',
    });
    expect(parseMercadoPagoPayment(paymentBody({ id: 'abc' }))).toEqual({
      ok: false,
      reason: 'invalid_id',
    });
  });

  it('rechaza un pago sin estado', () => {
    expect(parseMercadoPagoPayment(paymentBody({ status: '  ' }))).toEqual({
      ok: false,
      reason: 'missing_status',
    });
  });

  it('rechaza importes imposibles en vez de guardarlos a medias', () => {
    for (const amount of [undefined, -1, 'mil', NaN, Infinity, 1e13]) {
      expect(parseMercadoPagoPayment(paymentBody({ transaction_amount: amount }))).toEqual({
        ok: false,
        reason: 'invalid_amount',
      });
    }
  });

  it('nunca inventa un estado: lo desconocido queda como unknown', () => {
    expect(normalisePaymentStatus('algo_nuevo')).toBe('unknown');
    expect(normalisePaymentStatus(undefined)).toBe('unknown');
    expect(normalisePaymentStatus('APPROVED')).toBe('approved');
    for (const status of PAYMENT_STATUSES) {
      expect(normalisePaymentStatus(status)).toBe(status);
    }
    const parsed = parseMercadoPagoPayment(paymentBody({ status: 'algo_nuevo' }));
    expect(parsed.ok && parsed.payment.status).toBe('unknown');
  });

  it('descarta una moneda inválida y recorta textos largos', () => {
    const parsed = parseMercadoPagoPayment(
      paymentBody({ currency_id: 'pesos', external_reference: 'x'.repeat(500) }),
    );
    expect(parsed.ok && parsed.payment.currency).toBeNull();
    expect(parsed.ok && parsed.payment.externalReference?.length).toBe(200);
  });

  it('cae a date_approved/date_created y admite que no haya fecha', () => {
    const approved = parseMercadoPagoPayment(
      paymentBody({ date_last_updated: 'no-es-fecha', date_approved: '2026-01-02T03:04:05Z' }),
    );
    expect(approved.ok && approved.payment.lastUpdated).toBe('2026-01-02T03:04:05.000Z');

    const none = parseMercadoPagoPayment(
      paymentBody({ date_last_updated: undefined, date_approved: undefined, date_created: undefined }),
    );
    expect(none.ok && none.payment.lastUpdated).toBeNull();
  });

  it('mapea los argumentos de la RPC sin renombrar el estado', () => {
    const parsed = parseMercadoPagoPayment(paymentBody({ external_reference: 'evt-1' }));
    if (!parsed.ok) throw new Error('expected ok');
    expect(toRecordPaymentArgs(parsed.payment)).toEqual({
      p_mp_payment_id: DATA_ID,
      p_status: 'approved',
      p_amount: 1500.5,
      p_status_detail: 'accredited',
      p_currency: 'ARS',
      p_external_reference: 'evt-1',
      p_live_mode: false,
      p_mp_last_updated: '2026-12-26T04:00:00.000Z',
    });
  });
});

describe('fetchMercadoPagoPayment (cliente de la API)', () => {
  const okResponse = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

  it('falla cerrado sin token, sin llamar a la red', async () => {
    let called = false;
    const res = await fetchMercadoPagoPayment({
      paymentId: DATA_ID,
      accessToken: '   ',
      fetchImpl: (async () => {
        called = true;
        return okResponse(paymentBody());
      }) as any,
    });
    expect(res).toEqual({ ok: false, reason: 'missing_token' });
    expect(called).toBe(false);
  });

  it('rechaza un id que no es numérico', async () => {
    const res = await fetchMercadoPagoPayment({ paymentId: 'abc', accessToken: 'token' });
    expect(res).toEqual({ ok: false, reason: 'invalid_payment_id' });
  });

  it('consulta /v1/payments/{id} con el token en Authorization', async () => {
    const calls: any[] = [];
    const res = await fetchMercadoPagoPayment({
      paymentId: DATA_ID,
      accessToken: 'APP_USR-token',
      fetchImpl: (async (url: string, init: any) => {
        calls.push({ url, init });
        return okResponse(paymentBody());
      }) as any,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.mercadopago.com/v1/payments/${DATA_ID}`);
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.headers.Authorization).toBe('Bearer APP_USR-token');
    expect(res.ok && res.payment.status).toBe('approved');
  });

  it('distingue "no existe" de "no pude preguntar"', async () => {
    const notFound = await fetchMercadoPagoPayment({
      paymentId: DATA_ID,
      accessToken: 'token',
      fetchImpl: (async () => ({ ok: false, status: 404 })) as any,
    });
    expect(notFound).toEqual({ ok: false, reason: 'not_found' });

    const upstream = await fetchMercadoPagoPayment({
      paymentId: DATA_ID,
      accessToken: 'token',
      fetchImpl: (async () => ({ ok: false, status: 500 })) as any,
    });
    expect(upstream).toEqual({ ok: false, reason: 'upstream_error' });
  });

  it('trata la caída de red y el timeout como transitorios', async () => {
    const thrown = await fetchMercadoPagoPayment({
      paymentId: DATA_ID,
      accessToken: 'token',
      fetchImpl: (async () => {
        throw new Error('ECONNRESET');
      }) as any,
    });
    expect(thrown).toEqual({ ok: false, reason: 'upstream_error' });

    const aborted = await fetchMercadoPagoPayment({
      paymentId: DATA_ID,
      accessToken: 'token',
      fetchImpl: (async () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }) as any,
    });
    expect(aborted).toEqual({ ok: false, reason: 'timeout' });
  });

  it('no acepta una respuesta que no se puede leer o validar', async () => {
    const badJson = await fetchMercadoPagoPayment({
      paymentId: DATA_ID,
      accessToken: 'token',
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('html');
        },
      })) as any,
    });
    expect(badJson).toEqual({ ok: false, reason: 'invalid_response' });

    const noId = await fetchMercadoPagoPayment({
      paymentId: DATA_ID,
      accessToken: 'token',
      fetchImpl: (async () => okResponse({ status: 'approved', transaction_amount: 1 })) as any,
    });
    expect(noId).toEqual({ ok: false, reason: 'invalid_response' });
  });

  it('sólo los fallos terminales no se reintentan', () => {
    expect(isRetryablePaymentFailure('not_found')).toBe(false);
    expect(isRetryablePaymentFailure('invalid_payment_id')).toBe(false);
    for (const reason of ['missing_token', 'upstream_error', 'invalid_response', 'timeout'] as const) {
      expect(isRetryablePaymentFailure(reason)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Ruta real: /webhooks/mercadopago procesa el pago
// ---------------------------------------------------------------------------

interface Harness {
  port: number;
  calls: {
    fetchPayment: string[];
    recordPayment: NormalisedPayment[];
    released: string[];
  };
}

async function withPaymentServer(
  extraDeps: Partial<AppDeps>,
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const previousSecret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  const previousToken = process.env.MERCADOPAGO_ACCESS_TOKEN;
  process.env.MERCADOPAGO_WEBHOOK_SECRET = SECRET;
  delete process.env.MERCADOPAGO_ACCESS_TOKEN;

  const seen = new Set<string>();
  const calls: Harness['calls'] = { fetchPayment: [], recordPayment: [], released: [] };
  const deps: AppDeps = {
    supabaseUrl: 'http://localhost',
    supabaseAnonKey: 'anon',
    supabaseServiceKey: 'service',
    getUser: async () => null,
    createUserClient: () => ({ from: () => ({}), rpc: async () => ({ data: null, error: null }) }),
    createServiceClient: () => ({ from: () => ({}), rpc: async () => ({ data: null, error: null }) }),
    consumeRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: new Date().toISOString() }),
    recordWebhookDelivery: async (requestId: string) => {
      if (seen.has(requestId)) return false;
      seen.add(requestId);
      return true;
    },
    releaseWebhookDelivery: async (requestId: string) => {
      calls.released.push(requestId);
      seen.delete(requestId);
    },
    fetchPayment: async (paymentId: string) => {
      calls.fetchPayment.push(paymentId);
      const parsed = parseMercadoPagoPayment(paymentBody());
      if (!parsed.ok) throw new Error('bad fixture');
      return { ok: true, payment: parsed.payment };
    },
    recordPayment: async (payment: NormalisedPayment) => {
      calls.recordPayment.push(payment);
      return true;
    },
    ...extraDeps,
  };

  const server = createApp(deps).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn({ port, calls });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousSecret === undefined) delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
    else process.env.MERCADOPAGO_WEBHOOK_SECRET = previousSecret;
    if (previousToken === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN;
    else process.env.MERCADOPAGO_ACCESS_TOKEN = previousToken;
  }
}

function postWebhook(
  port: number,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<{ status: number; json: any }> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          ...headers,
        },
      },
      (res) => {
        let buf = '';
        res.on('data', (chunk) => (buf += chunk));
        res.on('end', () => {
          let json: any = null;
          try {
            json = buf ? JSON.parse(buf) : null;
          } catch {
            json = buf;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

const PAYMENT_PATH = `/webhooks/mercadopago?type=payment&data.id=${DATA_ID}`;

describe('POST /webhooks/mercadopago procesa el pago (HITO 72)', () => {
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    error = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  const now = () => Math.floor(Date.now() / 1000);
  const headers = (requestId = RID) => ({
    'x-signature': signatureHeader({ ts: now(), requestId }),
    'x-request-id': requestId,
  });

  it('consulta el pago firmado, lo persiste y lo informa', async () => {
    await withPaymentServer({}, async ({ port, calls }) => {
      const res = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true, applied: true });
      expect(calls.fetchPayment).toEqual([DATA_ID]);
      expect(calls.recordPayment).toHaveLength(1);
      expect(calls.recordPayment[0].status).toBe('approved');
      expect(calls.released).toEqual([]);
    });
  });

  it('informa `applied: false` cuando la notificación es más vieja que lo guardado', async () => {
    await withPaymentServer({ recordPayment: async () => false }, async ({ port }) => {
      const res = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true, applied: false });
    });
  });

  it('ignora tópicos que no son pagos sin consultar la API', async () => {
    await withPaymentServer({}, async ({ port, calls }) => {
      const res = await postWebhook(
        port,
        `/webhooks/mercadopago?type=merchant_order&data.id=${DATA_ID}`,
        { type: 'merchant_order', data: { id: DATA_ID } },
        headers(),
      );
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true, ignored: 'other' });
      expect(calls.fetchPayment).toEqual([]);
      expect(calls.recordPayment).toEqual([]);
    });
  });

  it('acusa recibo sin consultar la API si falta data.id', async () => {
    await withPaymentServer({}, async ({ port, calls }) => {
      const requestId = 'rid-sin-data-id';
      const res = await postWebhook(
        port,
        '/webhooks/mercadopago?type=payment',
        { type: 'payment' },
        {
          'x-signature': signatureHeader({ ts: now(), dataId: undefined as unknown as string, requestId }),
          'x-request-id': requestId,
        },
      );
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true, ignored: 'missing_payment_id' });
      expect(calls.fetchPayment).toEqual([]);
    });
  });

  it('un fallo transitorio responde 503 y libera la entrega para el reintento', async () => {
    let attempt = 0;
    const seen = new Set<string>();
    await withPaymentServer(
      {
        recordWebhookDelivery: async (requestId: string) => {
          if (seen.has(requestId)) return false;
          seen.add(requestId);
          return true;
        },
        releaseWebhookDelivery: async (requestId: string) => {
          seen.delete(requestId);
        },
        fetchPayment: async (paymentId: string) => {
          attempt += 1;
          if (attempt === 1) return { ok: false, reason: 'upstream_error' };
          const parsed = parseMercadoPagoPayment(paymentBody());
          if (!parsed.ok) throw new Error('bad fixture');
          return { ok: true, payment: { ...parsed.payment, id: paymentId } };
        },
      },
      async ({ port }) => {
        const first = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
        expect(first.status).toBe(503);
        expect(first.json).toMatchObject({ ok: false, retry: true, reason: 'upstream_error' });

        // El reintento de Mercado Pago reusa el mismo x-request-id: la marca se
        // liberó, así que se vuelve a procesar en vez de acusarse duplicado.
        const second = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
        expect(second.status).toBe(200);
        expect(second.json).toEqual({ ok: true, applied: true });
        expect(attempt).toBe(2);
      },
    );
  });

  it('un pago inexistente es terminal: 200 sin liberar la marca', async () => {
    const released: string[] = [];
    await withPaymentServer(
      {
        fetchPayment: async () => ({ ok: false, reason: 'not_found' }),
        releaseWebhookDelivery: async (requestId: string) => {
          released.push(requestId);
        },
      },
      async ({ port }) => {
        const first = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
        expect(first.status).toBe(200);
        expect(first.json).toEqual({ ok: true, ignored: 'not_found' });
        expect(released).toEqual([]);

        const second = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
        expect(second.json).toEqual({ ok: true, duplicate: true });
      },
    );
  });

  it('sin token de acceso responde 503 (falla cerrado) y libera la entrega', async () => {
    await withPaymentServer(
      { fetchPayment: undefined },
      async ({ port }) => {
        // Sin `fetchPayment` inyectado, la ruta usa el cliente real: no hay
        // MERCADOPAGO_ACCESS_TOKEN en el entorno, así que no hay consulta.
        const res = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
        expect(res.status).toBe(503);
        expect(res.json).toMatchObject({ ok: false, retry: true, reason: 'missing_token' });
      },
    );
  });

  it('si el almacén de pagos falla responde 503 y libera la entrega', async () => {
    await withPaymentServer(
      {
        recordPayment: async () => {
          throw new Error('db down');
        },
      },
      async ({ port, calls }) => {
        const res = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
        expect(res.status).toBe(503);
        expect(res.json).toMatchObject({ ok: false, retry: true, reason: 'storage_failed' });
        expect(calls.released).toEqual([RID]);
      },
    );
  });

  it('una reentrega con el mismo request-id no vuelve a consultar la API', async () => {
    await withPaymentServer({}, async ({ port, calls }) => {
      const first = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
      const second = await postWebhook(port, PAYMENT_PATH, paymentBody(), headers());
      expect(first.json).toEqual({ ok: true, applied: true });
      expect(second.json).toEqual({ ok: true, duplicate: true });
      expect(calls.fetchPayment).toEqual([DATA_ID]);
      expect(calls.recordPayment).toHaveLength(1);
    });
  });

  it('rechaza una notificación de pago con firma inválida antes de consultar nada', async () => {
    await withPaymentServer({}, async ({ port, calls }) => {
      const res = await postWebhook(port, PAYMENT_PATH, paymentBody(), {
        'x-signature': signatureHeader({ ts: now(), requestId: 'otro-request-id' }),
        'x-request-id': RID,
      });
      expect(res.status).toBe(401);
      expect(calls.fetchPayment).toEqual([]);
    });
  });
});
