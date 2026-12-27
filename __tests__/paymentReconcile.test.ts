// HITO 77: `POST /payments/reconcile`.
//
// Ejercita el backend express por HTTP con las costuras inyectadas. Lo que se
// prueba es la autorización y el contrato: JWT obligatorio, pertenencia vía RLS
// (cliente del usuario, nunca service_role), validación del cuerpo, y que sólo
// se registren los pagos que Mercado Pago atribuye a ESTE evento.

import http from 'http';
import { AddressInfo } from 'net';
import { createApp, type AppDeps, type SupabaseLike } from '../functions/app';
import type { SearchAllPaymentsResult } from '../functions/mercadopagoClient';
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
  truncated = false,
  nextOffset = 0,
): SearchAllPaymentsResult => ({
  ok: true,
  payments,
  skipped,
  total: payments.length + skipped,
  truncated,
  nextOffset,
});

interface Harness {
  port: number;
  userClient: { used: string[] };
  serviceCreations: () => number;
  searchCalls: string[];
  /** Offset con el que se pidió cada barrido (HITO 83). */
  searchStarts: number[];
  /** Escrituras del cursor de conciliación. */
  cursorWrites: { eventId: string; nextOffset: number; total: number | null }[];
  recorded: string[];
}

async function withServer(
  opts: {
    event?: Record<string, unknown> | null;
    eventError?: unknown;
    rateAllowed?: boolean;
    /** Resultado de la búsqueda; si se omite, no se inyecta (token ausente ⇒ 503). */
    searchResult?: SearchAllPaymentsResult;
    /** Cursor guardado del barrido anterior (HITO 83). */
    cursorOffset?: number;
    /** La lectura del cursor falla (la conciliación debe barrer desde 0). */
    cursorReadFails?: boolean;
    /** La escritura del cursor falla (los pagos ya guardados cuentan igual). */
    cursorWriteFails?: boolean;
    /** Ids de pago cuyo `recordPayment` debe fallar. */
    recordFailsFor?: string[];
    /** Ids de pago cuyo `recordPayment` devuelve `false` (notificación vieja). */
    recordIgnoresFor?: string[];
  },
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const userClient = fakeUserClient({ event: opts.event ?? null, eventError: opts.eventError });
  const searchCalls: string[] = [];
  const searchStarts: number[] = [];
  const cursorWrites: Harness['cursorWrites'] = [];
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
    deps.searchPayments = async (externalReference, options) => {
      searchCalls.push(externalReference);
      searchStarts.push(options?.startOffset ?? 0);
      return opts.searchResult!;
    };
  }
  // Cursor inyectado: el del backend real vive en `private` vía service_role.
  deps.getReconcileCursor = async () => {
    if (opts.cursorReadFails) throw new Error('CURSOR_READ_FAILED');
    return opts.cursorOffset ?? 0;
  };
  deps.setReconcileCursor = async (eventId, nextOffset, total) => {
    if (opts.cursorWriteFails) throw new Error('CURSOR_WRITE_FAILED');
    cursorWrites.push({ eventId, nextOffset, total });
  };

  const server = createApp(deps).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn({
      port,
      userClient,
      serviceCreations: () => serviceCreations,
      searchCalls,
      searchStarts,
      cursorWrites,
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
          nextOffset: 0,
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
        searchResult: okSearch([payment('100', EVENT_ID)], 0, true, 1000),
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(res.json).toMatchObject({
          ok: true,
          found: 1,
          applied: 1,
          truncated: true,
          nextOffset: 1000,
        });
        // El cursor queda guardado para que la próxima corrida no repita el tramo.
        expect(h.cursorWrites).toEqual([
          { eventId: EVENT_ID, nextOffset: 1000, total: 1 },
        ]);
      },
    );
  });

  it('un barrido completo no manda `truncated` y reinicia el cursor', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        searchResult: okSearch([payment('100', EVENT_ID)]),
        cursorOffset: 1000,
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(res.json).not.toHaveProperty('truncated');
        expect(res.json.nextOffset).toBe(0);
        expect(h.cursorWrites).toEqual([{ eventId: EVENT_ID, nextOffset: 0, total: 1 }]);
      },
    );
  });

  it('arranca el barrido en el cursor guardado (HITO 83)', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        searchResult: okSearch([payment('500', EVENT_ID)], 0, true, 1500),
        cursorOffset: 1000,
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(h.searchStarts).toEqual([1000]);
        expect(res.json.nextOffset).toBe(1500);
      },
    );
  });

  it('sin cursor legible barre desde el principio en vez de fallar', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        searchResult: okSearch([payment('100', EVENT_ID)]),
        cursorReadFails: true,
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(h.searchStarts).toEqual([0]);
        expect(res.json).toMatchObject({ ok: true, applied: 1, nextOffset: 0 });
      },
    );
  });

  it('si el cursor no se puede guardar, los pagos ya registrados cuentan', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        searchResult: okSearch([payment('100', EVENT_ID)], 0, true, 1000),
        cursorWriteFails: true,
      },
      async (h) => {
        const res = await post(h.port, '/payments/reconcile', { eventId: EVENT_ID }, AUTH);
        expect(res.status).toBe(200);
        expect(res.json).toMatchObject({ ok: true, applied: 1, truncated: true });
        expect(h.recorded).toEqual(['100']);
        expect(h.cursorWrites).toEqual([]);
      },
    );
  });
});
