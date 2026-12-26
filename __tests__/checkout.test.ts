// HITO 75: `POST /payments/checkout`.
//
// Ejercita el backend express por HTTP con las costuras inyectadas. Lo que se
// prueba es la autorización y el contrato: JWT obligatorio, pertenencia vía RLS
// (cliente del usuario, nunca service_role), validación del cuerpo, y que la
// preferencia creada lleve `external_reference = event_id`.

import http from 'http';
import { AddressInfo } from 'net';
import { createApp, type AppDeps, type SupabaseLike } from '../functions/app';
import type { CreatePreferenceResult } from '../functions/mercadopagoClient';

const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';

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

interface Harness {
  port: number;
  userClient: { used: string[] };
  serviceCreations: () => number;
  preferenceCalls: unknown[];
}

async function withServer(
  opts: {
    event?: Record<string, unknown> | null;
    eventError?: unknown;
    rateAllowed?: boolean;
    /** Si se omite, se usa el cliente real (token ausente ⇒ missing_token). */
    preferenceResult?: CreatePreferenceResult;
    accessToken?: string;
    notificationUrl?: string;
    backUrl?: string;
  },
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const userClient = fakeUserClient({ event: opts.event ?? null, eventError: opts.eventError });
  const preferenceCalls: unknown[] = [];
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
    mercadopagoAccessToken: opts.accessToken,
    mercadopagoNotificationUrl: opts.notificationUrl,
    mercadopagoBackUrl: opts.backUrl,
    // El scraper no se prueba aquí; un stub evita red.
    fetchImpl: (async () => {
      throw new Error('unexpected fetch');
    }) as any,
  };
  // Inyectar createPreference sólo si el test lo pide; si no, se ejerce el real.
  if (opts.preferenceResult) {
    deps.createPreference = async (payload) => {
      preferenceCalls.push(payload);
      return opts.preferenceResult!;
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
      preferenceCalls,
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
const validBody = { eventId: EVENT_ID, amount: 1500, currency: 'ARS', title: 'Reserva' };

describe('POST /payments/checkout', () => {
  it('sin JWT devuelve 401 y no crea preferencia', async () => {
    await withServer(
      { event: { id: EVENT_ID }, preferenceResult: { ok: true, preferenceId: 'p', initPoint: 'https://x', sandboxInitPoint: null } },
      async (h) => {
        const res = await post(h.port, '/payments/checkout', validBody);
        expect(res.status).toBe(401);
        expect(h.preferenceCalls).toHaveLength(0);
        expect(h.serviceCreations()).toBe(0);
      },
    );
  });

  it('eventId que no es uuid devuelve 400', async () => {
    await withServer({ event: { id: EVENT_ID } }, async (h) => {
      const res = await post(h.port, '/payments/checkout', { ...validBody, eventId: 'x' }, AUTH);
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false, error: 'invalid_event_id' });
      expect(h.userClient.used).toHaveLength(0);
    });
  });

  it('importe no positivo devuelve 400', async () => {
    await withServer({ event: { id: EVENT_ID } }, async (h) => {
      const res = await post(h.port, '/payments/checkout', { ...validBody, amount: 0 }, AUTH);
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false, error: 'invalid_amount' });
    });
  });

  it('moneda inválida devuelve 400', async () => {
    await withServer({ event: { id: EVENT_ID } }, async (h) => {
      const res = await post(h.port, '/payments/checkout', { ...validBody, currency: 'pesos' }, AUTH);
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false, error: 'invalid_currency' });
    });
  });

  it('evento no visible para el usuario (RLS vacío) devuelve 403 y no crea preferencia', async () => {
    await withServer(
      { event: null, preferenceResult: { ok: true, preferenceId: 'p', initPoint: 'https://x', sandboxInitPoint: null } },
      async (h) => {
        const res = await post(h.port, '/payments/checkout', validBody, AUTH);
        expect(res.status).toBe(403);
        expect(res.json).toEqual({ ok: false, error: 'forbidden' });
        expect(h.preferenceCalls).toHaveLength(0);
        expect(h.userClient.used).toContain('events');
      },
    );
  });

  it('error de la consulta de pertenencia devuelve 500', async () => {
    await withServer({ event: null, eventError: { message: 'db down' } }, async (h) => {
      const res = await post(h.port, '/payments/checkout', validBody, AUTH);
      expect(res.status).toBe(500);
      expect(res.json).toEqual({ ok: false, error: 'internal' });
    });
  });

  it('el dueño crea la preferencia con external_reference = event_id (201)', async () => {
    await withServer(
      {
        event: { id: EVENT_ID },
        preferenceResult: {
          ok: true,
          preferenceId: 'pref-9',
          initPoint: 'https://www.mercadopago.com/checkout?pref=pref-9',
          sandboxInitPoint: 'https://sandbox.mercadopago.com/checkout?pref=pref-9',
        },
        notificationUrl: 'https://ops.example/webhooks/mercadopago',
        backUrl: 'https://ops.example/gracias',
      },
      async (h) => {
        const res = await post(h.port, '/payments/checkout', validBody, AUTH);
        expect(res.status).toBe(201);
        expect(res.json).toEqual({
          ok: true,
          preferenceId: 'pref-9',
          initPoint: 'https://www.mercadopago.com/checkout?pref=pref-9',
          sandboxInitPoint: 'https://sandbox.mercadopago.com/checkout?pref=pref-9',
        });
        expect(h.preferenceCalls).toHaveLength(1);
        const payload = h.preferenceCalls[0] as any;
        expect(payload.external_reference).toBe(EVENT_ID);
        expect(payload.notification_url).toBe('https://ops.example/webhooks/mercadopago');
        expect(payload.back_urls.success).toBe('https://ops.example/gracias');
        // Autorización por el cliente del usuario, nunca service_role.
        expect(h.userClient.used).toContain('events');
        expect(h.serviceCreations()).toBe(0);
      },
    );
  });

  it('usa un título por defecto si el cuerpo no manda uno', async () => {
    await withServer(
      { event: { id: EVENT_ID }, preferenceResult: { ok: true, preferenceId: 'p', initPoint: 'https://x', sandboxInitPoint: null } },
      async (h) => {
        const { title, ...sinTitulo } = validBody;
        const res = await post(h.port, '/payments/checkout', sinTitulo, AUTH);
        expect(res.status).toBe(201);
        const payload = h.preferenceCalls[0] as any;
        expect(payload.items[0].title).toBe('Reserva de evento');
      },
    );
  });

  it('fallo del upstream de Mercado Pago devuelve 502', async () => {
    await withServer(
      { event: { id: EVENT_ID }, preferenceResult: { ok: false, reason: 'upstream_error' } },
      async (h) => {
        const res = await post(h.port, '/payments/checkout', validBody, AUTH);
        expect(res.status).toBe(502);
        expect(res.json).toEqual({ ok: false, error: 'checkout_unavailable' });
      },
    );
  });

  it('sin access token configurado devuelve 503 (fail-closed, sin red)', async () => {
    await withServer({ event: { id: EVENT_ID } }, async (h) => {
      const res = await post(h.port, '/payments/checkout', validBody, AUTH);
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ ok: false, error: 'checkout_unavailable' });
    });
  });

  it('rate limit agotado devuelve 429', async () => {
    await withServer({ event: { id: EVENT_ID }, rateAllowed: false }, async (h) => {
      const res = await post(h.port, '/payments/checkout', validBody, AUTH);
      expect(res.status).toBe(429);
      expect(res.json).toEqual({ error: 'rate_limited' });
    });
  });
});
