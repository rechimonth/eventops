// HITO 77: `POST /payments/reconcile`.
//
// Ejercita el backend express por HTTP con las costuras inyectadas. Lo que se
// prueba es la autorización y el contrato: JWT obligatorio, pertenencia vía RLS
// (cliente del usuario, nunca service_role), validación del cuerpo, y que sólo
// se registren los pagos que Mercado Pago atribuye a ESTE evento.

import http from 'http';
import { AddressInfo } from 'net';
import { createApp, type AppDeps, type SupabaseLike } from '../functions/app';
import type { SearchPaymentsResult } from '../functions/mercadopagoClient';
import type { NormalisedPayment } from '../functions/mercadopagoPayment';

const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';
const OTHER_EVENT_ID = '11111111-2222-4333-8444-555555555555';

const payment = (id: string, externalReference: string | null): NormalisedPayment => ({
  id,
  status: 'approved',
  statusDetail: 'accredited',
  externalReference,
  amount: 1500,
  currency: 'ARS',
  liveMode: false,
  lastUpdated: '2026-12-26T01:00:00.000Z',
});

function fakeUserClient(opts: {
  event: Record<string, unknown> | null;
  eventError?: unknown;
}): SupabaseLike & { used: string[] } {
  const used: string[] = [];
  return {
    used,
    rpc: async () => ({ data: null, error: null }),
    from(table: string) {
      used.push(table);
      const q: any = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () =>
          table === 'events'
            ? { data: opts.event, error: opts.eventError ?? null }
            : { data: null, error: null },
      };
      return q;
    },
  };
}

const okSearch = (
  payments: NormalisedPayment[],
  skipped = 0,
  truncated?: boolean,
): SearchPaymentsResult => ({
  ok: true,
  payments,
  skipped,
  total: payments.length + skipped,
  ...(truncated ? { truncated: true } : {}),
});

interface Harness {
  port: number;
  userClient: { used: string[] };
  serviceCreations: () => number;
  searchCalls: string[];
  recorded: string[];
}

async function withServer(
  opts: {
    event?: Record<string, unknown> | null;
    eventError?: unknown;
    rateAllowed?: boolean;
    /** Resultado de la búsqueda; si se omite, no se inyecta (token ausente ⇒ 503). */
    searchResult?: SearchPaymentsResult;
    /** Ids de pago cuyo `recordPayment` debe fallar. */
    recordFailsFor?: string[];
    /** Ids de pago cuyo `recordPayment` devuelve `false` (notificación vieja). */
    recordIgnoresFor?: string[];
  },
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const userClient = fakeUserClient({ event: opts.event ?? null, eventError: opts.eventError });
  const searchCalls: string[] = [];
  const recorded: string[] = [];
  let serviceCreations = 0;

  const deps: AppDeps = {
    supabaseUrl: 'http://localhost',
    supabaseAnonKey: 'anon',
    supabaseServiceKey: 'service',
    getUser: async (token) => (token === 'good' ? { id: 'user-1' } : null),
    createUserClient: () => userClient,
    createServiceClient: () => {
      serviceCreations += 1;
      return { from: () => ({} as any), rpc: async () => ({ data: null, error: null }) };
    },
    consumeRateLimit: async () => ({
      allowed: opts.rateAllowed ?? true,
      remaining: 9,
      resetAt: new Date(Date.now() + 60_000).toISOString(),
    }),
    // Stub de red: la búsqueda real se ejercita en mercadopagoPaymentSearch.test.ts.
    fetchImpl: (async () => {
      throw new Error('unexpected fetch');
    }) as any,
    recordPayment: async (p) => {
      if (opts.recordFailsFor?.includes(p.id)) throw new Error('PAYMENT_STORAGE_FAILED');
      recorded.push(p.id);
      return !opts.recordIgnoresFor?.includes(p.id);
    },
  };
  if (opts.searchResult) {
    deps.searchPayments = async (externalReference) => {
      searchCalls.push(externalReference);
      return opts.searchResult!;
    };
  }

  const server = createApp(deps).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn({
      port,
      userClient,
      serviceCreations: () => serviceCreations,
      searchCalls,
      recorded,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function post(
  port: number,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const data = JSON.stringify(body ?? {});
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
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let json: any = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = raw;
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

const AUTH = { Authorization: 'Bearer good' };

describe('POST /payments/reconcile', () => {
  it('sin JWT devuelve 401 y no busca ni escribe', async () => {
    await withServer({ event: { id: EVENT_ID }, searchResult: okSearch([]) }, async (h) => {
      const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID });
      expect(res.status).toBe(401);
      expect(h.searchCalls).toHaveLength(0);
      expect(h.recorded).toHaveLength(0);
      expect(h.serviceCreations()).toBe(0);
    });
  });

  it('eventId que no es uuid devuelve 400 sin consultar', async () => {
    await withServer({ event: { id: EVENT_ID }, searchResult: okSearch([]) }, async (h) => {
      const res = await post(h.port, '/payments/reconcile', { eventId: 'x' }, AUTH);
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false, error: 'invalid_event_id' });
      expect(h.userClient.used).toHaveLength(0);
      expect(h.searchCalls).toHaveLength(0);
    });
  });

  it('evento no visible para el usuario (RLS vacío) devuelve 403 y no busca', async () => {
    await withServer({ event: null, searchResult: okSearch([payment('1', EVENT_ID)]) }, async (h) => {
      const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
      expect(res.status).toBe(403);
      expect(res.json).toEqual({ ok: false, error: 'forbidden' });
      expect(h.searchCalls).toHaveLength(0);
      expect(h.recorded).toHaveLength(0);
      expect(h.userClient.used).toContain('events');
    });
  });

  it('error de la consulta de pertenencia devuelve 500', async () => {
    await withServer({ event: null, eventError: { message: 'db down' } }, async (h) => {
      const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
      expect(res.status).toBe(500);
      expect(res.json).toEqual({ ok: false, error: 'internal' });
      expect(h.searchCalls).toHaveLength(0);
    });
  });

  it('el dueño concilia: sólo registra los pagos de ESTE evento', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        searchResult: okSearch(
          [payment('100', EVENT_ID), payment('200', OTHER_EVENT_ID), payment('300', EVENT_ID)],
          2,
        ),
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(res.json).toEqual({
          ok: true,
          found: 3,
          applied: 2,
          failed: 0,
          foreign: 1,
          skipped: 2,
        });
        expect(h.recorded).toEqual(['100', '300']);
        // La búsqueda se pidió por el event_id y la autorización fue el cliente
        // del usuario, nunca service_role.
        expect(h.searchCalls).toEqual([EVENT_ID]);
        expect(h.userClient.used).toContain('events');
        expect(h.serviceCreations()).toBe(0);
      },
    );
  });

  it('un pago que ya estaba (applied=false) no se cuenta pero no rompe', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        searchResult: okSearch([payment('100', EVENT_ID), payment('200', EVENT_ID)]),
        recordIgnoresFor: ['200'],
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(res.json).toMatchObject({ ok: true, found: 2, applied: 1, failed: 0 });
        expect(h.recorded).toEqual(['100', '200']);
      },
    );
  });

  it('si un pago no se puede guardar, sigue con los demás (200 + failed)', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        searchResult: okSearch([payment('100', EVENT_ID), payment('200', EVENT_ID)]),
        recordFailsFor: ['100'],
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(res.json).toMatchObject({ ok: true, found: 2, applied: 1, failed: 1 });
      },
    );
  });

  it('sin access token configurado devuelve 503 (fail-closed, sin red)', async () => {
    await withServer({ event: { id: EVENT_ID } }, async (h) => {
      const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ ok: false, error: 'reconcile_unavailable' });
      expect(h.recorded).toHaveLength(0);
    });
  });

  it('un fallo del upstream de Mercado Pago devuelve 502', async () => {
    await withServer(
      { event: { id: EVENT_ID }, searchResult: { ok: false, reason: 'upstream_error' } },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(502);
        expect(res.json).toEqual({ ok: false, error: 'reconcile_unavailable' });
        expect(h.recorded).toHaveLength(0);
      },
    );
  });

  it('rate limit agotado devuelve 429', async () => {
    await withServer(
      { event: { id: EVENT_ID }, rateAllowed: false, searchResult: okSearch([]) },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(429);
        expect(res.json).toEqual({ error: 'rate_limited' });
        expect(h.searchCalls).toHaveLength(0);
      },
    );
  });

  it('un barrido truncado se informa, no se presenta como revisión completa', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        searchResult: okSearch([payment('100', EVENT_ID)], 0, true),
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(res.json).toMatchObject({ ok: true, found: 1, applied: 1, truncated: true });
      },
    );
  });

  it('un barrido completo no manda `truncated`', async () => {
    await withServer(
      { event: { id: EVENT_ID }, searchResult: okSearch([payment('100', EVENT_ID)]) },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(res.json).not.toHaveProperty('truncated');
      },
    );
  });
});
