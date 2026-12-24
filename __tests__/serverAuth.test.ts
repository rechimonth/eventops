// HITO 47: `/ai/rsvp-chase` usaba el cliente service_role (salta RLS) con un
// `eventId` arbitrario y sin comprobar pertenencia: cualquier usuario
// autenticado podía leer el conteo de RSVP pendientes de un evento ajeno.
//
// Estos tests ejercitan el backend real (express) por HTTP, con las costuras de
// Supabase inyectadas: el endpoint debe usar el JWT del llamador (RLS), devolver
// 403 si el evento no es visible y NO tocar el cliente service_role.

import http from 'http';
import { AddressInfo } from 'net';
import { createHmac } from 'node:crypto';
import { createApp, type AppDeps, type SupabaseLike } from '../functions/app';

interface FakeUserClient extends SupabaseLike {
  used: string[];
}

interface FakeServiceClient extends SupabaseLike {
  used: string[];
}

function fakeUserClient(opts: {
  event: Record<string, unknown> | null;
  pending?: number | null;
  eventError?: unknown;
  guestsError?: unknown;
}): FakeUserClient {
  const used: string[] = [];
  return {
    used,
    rpc(functionName: string) {
      used.push(`rpc:${functionName}`);
      return Promise.resolve({ data: null, error: null });
    },
    from(table: string) {
      used.push(table);
      const q: any = {
        select: () => q,
        eq: () => q,
        gt: () => q,
        in: () => q,
        update: () => q,
        maybeSingle: async () => {
          if (table === 'events') return { data: opts.event, error: opts.eventError ?? null };
          return { data: null, error: null };
        },
        then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
          const result =
            table === 'guests'
              ? { count: opts.pending ?? 0, error: opts.guestsError ?? null }
              : { data: [], error: null };
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return q;
    },
  };
}

function fakeServiceClient(opts: {
  rsvpResult: { data: unknown; error: unknown };
  invitationResult?: { data: unknown; error: unknown };
  insertError?: unknown;
}): FakeServiceClient {
  const used: string[] = [];
  return {
    used,
    rpc(functionName: string) {
      used.push(`rpc:${functionName}`);
      if (functionName === 'backend_healthcheck') return Promise.resolve({ data: true, error: null });
      if (functionName === 'guest_invitation_by_slug') {
        return Promise.resolve(opts.invitationResult ?? { data: [], error: null });
      }
      return Promise.resolve(opts.rsvpResult);
    },
    from(table: string) {
      used.push(table);
      return {
        insert: async () => ({ error: opts.insertError ?? null }),
      };
    },
  };
}

interface Harness {
  port: number;
  userClient: FakeUserClient;
  serviceClient: FakeServiceClient;
  serviceCreations: () => number;
  userCreations: () => number;
  rateLimitCalls: () => number;
  rateLimitHashes: string[];
  logEntries: Record<string, unknown>[];
}

async function withServer(
  opts: {
    event?: Record<string, unknown> | null;
    pending?: number | null;
    eventError?: unknown;
    guestsError?: unknown;
    rsvpResult?: { data: unknown; error: unknown };
    webhookInsertError?: unknown;
    paymentResource?: Record<string, unknown>;
    invitation?: Record<string, unknown> | null;
    invitationError?: unknown;
    landingOrigin?: string;
    rateLimitAllowed?: boolean;
    rateLimitFailure?: boolean;
  },
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const userClient = fakeUserClient({
    event: opts.event ?? null,
    pending: opts.pending,
    eventError: opts.eventError,
    guestsError: opts.guestsError,
  });
  const serviceClient = fakeServiceClient({
    rsvpResult: opts.rsvpResult ?? { data: 1, error: null },
    invitationResult: opts.invitationError
      ? { data: null, error: opts.invitationError }
      : { data: opts.invitation ? [opts.invitation] : [], error: null },
    insertError: opts.webhookInsertError,
  });
  let serviceCreations = 0;
  let userCreations = 0;
  let rateLimitCalls = 0;
  const rateLimitHashes: string[] = [];
  const logEntries: Record<string, unknown>[] = [];

  const deps: AppDeps = {
    supabaseUrl: 'http://localhost',
    supabaseAnonKey: 'anon',
    supabaseServiceKey: 'service',
    getUser: async (token) => (token === 'good' ? { id: 'user-1' } : null),
    createUserClient: () => {
      userCreations += 1;
      return userClient;
    },
    createServiceClient: () => {
      serviceCreations += 1;
      return serviceClient;
    },
    llm: async () => 'tres opciones',
    consumeRateLimit: async (keyHash) => {
      rateLimitCalls += 1;
      rateLimitHashes.push(keyHash);
      if (opts.rateLimitFailure) throw new Error('rate limit database unavailable');
      return {
        allowed: opts.rateLimitAllowed !== false,
        remaining: opts.rateLimitAllowed === false ? 0 : 9,
        resetAt: new Date(Date.now() + 60000).toISOString(),
      };
    },
    logger: (entry) => logEntries.push(entry),
    mercadoPagoWebhookSecret: 'test-webhook-secret',
    mercadoPagoAccessToken: 'test-access-token',
    landingOrigin: opts.landingOrigin,
    // Stubs deterministas: el scraper y la consulta a Mercado Pago no usan red.
    fetchImpl: (async (url: string) => ({
      ok: true,
      json: async () => String(url).includes('api.mercadopago.com')
        ? (opts.paymentResource ?? {
            id: '12345678', status: 'approved', status_detail: 'accredited',
            external_reference: 'eventops-test-ref', transaction_amount: 100,
            currency_id: 'ARS', live_mode: false, date_approved: '2026-12-23T12:00:00Z',
          })
        : { AbstractText: 'x' },
    })) as any,
  };

  const server = createApp(deps).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn({
      port,
      userClient,
      serviceClient,
      serviceCreations: () => serviceCreations,
      userCreations: () => userCreations,
      rateLimitCalls: () => rateLimitCalls,
      rateLimitHashes,
      logEntries,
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
): Promise<{ status: number; json: any; headers: http.IncomingHttpHeaders }> {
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
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json: any = null;
          try {
            json = buf ? JSON.parse(buf) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}


function get(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        let buf = '';
        res.on('data', (chunk) => (buf += chunk));
        res.on('end', () => {
          let json: any = null;
          try { json = buf ? JSON.parse(buf) : null; } catch { json = null; }
          resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function options(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'OPTIONS', headers },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const AUTH = { Authorization: 'Bearer good' };

function mercadoPagoSignature(requestId: string, resourceId: string, ts = '1766491200000') {
  const manifest = `id:${resourceId};request-id:${requestId};ts:${ts};`;
  const v1 = createHmac('sha256', 'test-webhook-secret').update(manifest).digest('hex');
  return `ts=${ts},v1=${v1}`;
}


describe('backend health and shared rate limiting', () => {
  it('liveness is independent from Supabase readiness', async () => {
    await withServer({}, async (h) => {
      const live = await get(h.port, '/health/live');
      expect(live.status).toBe(200);
      expect(live.json).toEqual({ status: 'ok' });
      expect(h.serviceCreations()).toBe(0);

      const ready = await get(h.port, '/health/ready');
      expect(ready.status).toBe(200);
      expect(ready.json).toEqual({ status: 'ready' });
      expect(h.serviceClient.used).toContain('rpc:backend_healthcheck');
      expect(h.serviceCreations()).toBe(1);
    });
  });

  it('fails closed when the shared rate-limit store is unavailable', async () => {
    await withServer({ rateLimitFailure: true }, async (h) => {
      const result = await post(h.port, '/ai/boundary', { input: 'hola' }, AUTH);
      expect(result.status).toBe(503);
      expect(result.json.error).toBe('rate_limit_unavailable');
      expect(result.headers['x-request-id']).toBeTruthy();
      expect(h.userCreations()).toBe(0);
      expect(h.rateLimitCalls()).toBe(1);
      expect(h.logEntries.some((entry) => entry.event === 'rate_limit.unavailable')).toBe(true);
    });
  });

  it('returns retry metadata when a shared limit is exceeded', async () => {
    await withServer({ rateLimitAllowed: false }, async (h) => {
      const result = await post(h.port, '/ai/boundary', { input: 'hola' }, AUTH);
      expect(result.status).toBe(429);
      expect(result.json.error).toBe('rate_limited');
      expect(result.headers['ratelimit-limit']).toBe('10');
      expect(result.headers['ratelimit-remaining']).toBe('0');
      expect(result.headers['retry-after']).toBeTruthy();
      expect(h.userCreations()).toBe(0);
    });
  });

  it('hashes the client identity and bucket instead of storing an IP address', async () => {
    await withServer({}, async (h) => {
      await post(h.port, '/rsvp', { slug: 'abcdefgh1234' });
      await post(h.port, '/rsvp', { slug: 'abcdefgh1234' });
      expect(h.rateLimitHashes).toHaveLength(2);
      expect(h.rateLimitHashes[0]).toMatch(/^[a-f0-9]{64}$/);
      expect(h.rateLimitHashes[0]).toBe(h.rateLimitHashes[1]);
      expect(h.rateLimitHashes[0]).not.toContain('127.0.0.1');
    });
  });
});


describe('public invitation read: capability-scoped allowlist', () => {
  const guestInvite = {
    guest_name: 'Invitada Demo',
    event_name: 'Evento Demo',
    event_date: '2027-04-10T18:00:00.000Z',
    venue: 'Salón del Parque',
    table_id: 'M2',
    rsvp_status: 'confirmed',
    phone: '+54 11 5555 1234',
    dietary: 'dato privado',
    invite_slug: 'secret-capability-must-not-be-forwarded',
    qr_token: 'private-qr-token',
  };

  it('returns only the six guest-facing fields from the database allowlist', async () => {
    await withServer({ invitation: guestInvite }, async (h) => {
      const result = await get(h.port, '/rsvp/abcdefgh1234');
      expect(result.status).toBe(200);
      expect(result.json).toEqual({
        ok: true,
        invitation: {
          guestName: 'Invitada Demo',
          eventName: 'Evento Demo',
          eventDate: '2027-04-10T18:00:00.000Z',
          venue: 'Salón del Parque',
          tableId: 'M2',
          rsvpStatus: 'confirmed',
        },
        requestId: expect.any(String),
      });
      expect(Object.keys(result.json.invitation).sort()).toEqual([
        'eventDate', 'eventName', 'guestName', 'rsvpStatus', 'tableId', 'venue',
      ]);
      expect(JSON.stringify(result.json)).not.toContain('5555');
      expect(JSON.stringify(result.json)).not.toContain('dato privado');
      expect(JSON.stringify(result.json)).not.toContain('secret-capability');
      expect(JSON.stringify(result.json)).not.toContain('private-qr-token');
      expect(h.serviceClient.used).toContain('rpc:guest_invitation_by_slug');
      expect(h.userCreations()).toBe(0);
    });
  });

  it('rejects a malformed slug before invoking the service RPC', async () => {
    await withServer({ invitation: guestInvite }, async (h) => {
      const result = await get(h.port, '/rsvp/%2E%2E%2Fprivate');
      expect(result.status).toBe(400);
      expect(result.json.error).toBe('invalid_invitation');
      expect(h.serviceCreations()).toBe(0);
    });
  });

  it('returns 404 for an unknown or expired capability', async () => {
    await withServer({}, async (h) => {
      const result = await get(h.port, '/rsvp/abcdefgh1234');
      expect(result.status).toBe(404);
      expect(result.json.error).toBe('invitation_not_found');
      expect(h.serviceClient.used).toContain('rpc:guest_invitation_by_slug');
    });
  });

  it('fails closed when the public invitation RPC is unavailable', async () => {
    await withServer({ invitationError: { message: 'private database error' } }, async (h) => {
      const result = await get(h.port, '/rsvp/abcdefgh1234');
      expect(result.status).toBe(503);
      expect(result.json.error).toBe('invitation_temporarily_unavailable');
      expect(JSON.stringify(result.json)).not.toContain('private database error');
      expect(h.logEntries.some((entry) => entry.event === 'public_invitation.lookup_failed')).toBe(true);
    });
  });
});

describe('CORS de la landing', () => {
  it('permite preflight JSON/Authorization solo para el origen configurado', async () => {
    await withServer({ landingOrigin: 'https://mi-boda.eventops.app' }, async (h) => {
      const res = await options(h.port, '/rsvp', {
        Origin: 'https://mi-boda.eventops.app',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type',
      });
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('https://mi-boda.eventops.app');
      expect(res.headers['access-control-allow-methods']).toContain('POST');
      expect(res.headers['access-control-allow-headers']).toContain('Authorization');
      expect(res.headers.vary).toContain('Origin');
    });
  });

  it('rechaza preflight de un origen no autorizado', async () => {
    await withServer({ landingOrigin: 'https://mi-boda.eventops.app' }, async (h) => {
      const res = await options(h.port, '/rsvp', {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
      });
      expect(res.status).toBe(403);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });
});

describe('/ai/rsvp-chase: autorización por pertenencia (HITO 47)', () => {
  it('sin JWT devuelve 401 y no crea clientes', async () => {
    await withServer({}, async (h) => {
      const res = await post(h.port, '/ai/rsvp-chase', { eventId: EVENT_ID });
      expect(res.status).toBe(401);
      expect(h.userCreations()).toBe(0);
      expect(h.serviceCreations()).toBe(0);
    });
  });

  it('JWT inválido devuelve 401', async () => {
    await withServer({}, async (h) => {
      const res = await post(h.port, '/ai/rsvp-chase', { eventId: EVENT_ID }, { Authorization: 'Bearer bad' });
      expect(res.status).toBe(401);
      expect(h.userCreations()).toBe(0);
    });
  });

  it('eventId mal formado devuelve 400 sin consultar la base', async () => {
    await withServer({ event: { id: EVENT_ID } }, async (h) => {
      const res = await post(h.port, '/ai/rsvp-chase', { eventId: 'no-es-uuid' }, AUTH);
      expect(res.status).toBe(400);
      expect(h.userCreations()).toBe(0);
      expect(h.serviceCreations()).toBe(0);
    });
  });

  it('evento no visible (ajeno) devuelve 403 y no usa service_role', async () => {
    await withServer({ event: null }, async (h) => {
      const res = await post(h.port, '/ai/rsvp-chase', { eventId: EVENT_ID }, AUTH);
      expect(res.status).toBe(403);
      expect(h.serviceCreations()).toBe(0);
      expect(h.userClient.used).toEqual(['events']);
    });
  });

  it('evento visible (dueño o colaborador) cuenta con el cliente del usuario', async () => {
    await withServer({ event: { id: EVENT_ID }, pending: 7 }, async (h) => {
      const res = await post(h.port, '/ai/rsvp-chase', { eventId: EVENT_ID }, AUTH);
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ eventId: EVENT_ID, pending: 7, sent: 0 });
      // El conteo sale del cliente RLS del usuario, nunca del service_role.
      expect(h.serviceCreations()).toBe(0);
      expect(h.userClient.used).toEqual(['events', 'guests']);
    });
  });

  it('un error de RLS al comprobar el evento devuelve 500 (no finge 0)', async () => {
    await withServer({ event: null, eventError: { message: 'rls' } }, async (h) => {
      const res = await post(h.port, '/ai/rsvp-chase', { eventId: EVENT_ID }, AUTH);
      expect(res.status).toBe(503);
      expect(res.json).toMatchObject({ error: 'temporarily_unavailable' });
      expect(h.serviceCreations()).toBe(0);
    });
  });
});

describe('regresiones del refactor a createApp', () => {
  it('/ai/boundary sigue exigiendo JWT', async () => {
    await withServer({}, async (h) => {
      const res = await post(h.port, '/ai/boundary', { input: 'hola' });
      expect(res.status).toBe(401);
    });
  });

  it('/ai/boundary con JWT responde con el LLM inyectado', async () => {
    await withServer({}, async (h) => {
      const res = await post(h.port, '/ai/boundary', { input: 'hola' }, AUTH);
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ options: 'tres opciones' });
    });
  });

  it('/rsvp público usa el cliente service_role acotado al slug', async () => {
    await withServer({ rsvpResult: { data: 1, error: null } }, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'confirmed' });
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true });
      expect(h.serviceCreations()).toBe(1);
      expect(h.serviceClient.used).toEqual(['rpc:rsvp_by_slug']);
      expect(h.userCreations()).toBe(0);
    });
  });

  it('/rsvp rechaza un slug inválido sin tocar la base', async () => {
    await withServer({}, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'bad', status: 'confirmed' });
      expect(res.status).toBe(400);
      expect(h.serviceCreations()).toBe(0);
    });
  });
});

describe('Mercado Pago webhook: HMAC + persistencia idempotente', () => {
  it('no toma data.id del body como sustituto del parámetro firmado', async () => {
    await withServer({}, async (h) => {
      const res = await post(
        h.port,
        '/webhooks/mercadopago',
        { type: 'payment', data: { id: '12345678' } },
        { 'x-request-id': 'mp-no-query-id', 'x-signature': mercadoPagoSignature('mp-no-query-id', '12345678') },
      );
      expect(res.status).toBe(400);
      expect(res.json).toMatchObject({ ok: false, error: 'missing_resource_id' });
      expect(res.json.requestId).toBe('mp-no-query-id');
      expect(h.serviceCreations()).toBe(0);
    });
  });

  it('rechaza una firma inválida antes de tocar la base', async () => {
    await withServer({}, async (h) => {
      const res = await post(
        h.port,
        '/webhooks/mercadopago?data.id=12345678',
        { type: 'payment', data: { id: '12345678' } },
        { 'x-request-id': 'mp-req-invalid', 'x-signature': 'ts=1766491200000,v1=00' },
      );
      expect(res.status).toBe(401);
      expect(h.serviceCreations()).toBe(0);
    });
  });

  it('verifica HMAC, consulta el pago a Mercado Pago y persiste el evento', async () => {
    await withServer({}, async (h) => {
      const requestId = 'mp-req-valid-1';
      const resourceId = '12345678';
      const res = await post(
        h.port,
        `/webhooks/mercadopago?data.id=${resourceId}`,
        { type: 'payment', action: 'payment.updated', data: { id: resourceId } },
        {
          'x-request-id': requestId,
          'x-signature': mercadoPagoSignature(requestId, resourceId),
        },
      );
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true, stored: true, processing: 'verified_unmapped' });
      expect(h.serviceClient.used).toEqual(['mercadopago_webhook_events']);
    });
  });

  it('trata request_id duplicado como entrega idempotente', async () => {
    await withServer({ webhookInsertError: { code: '23505' } }, async (h) => {
      const requestId = 'mp-req-duplicate';
      const resourceId = '12345678';
      const res = await post(
        h.port,
        `/webhooks/mercadopago?data.id=${resourceId}`,
        { type: 'payment', data: { id: resourceId } },
        {
          'x-request-id': requestId,
          'x-signature': mercadoPagoSignature(requestId, resourceId),
        },
      );
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true, duplicate: true });
    });
  });
});
