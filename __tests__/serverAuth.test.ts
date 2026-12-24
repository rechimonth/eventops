// HITO 47: `/ai/rsvp-chase` usaba el cliente service_role (salta RLS) con un
// `eventId` arbitrario y sin comprobar pertenencia: cualquier usuario
// autenticado podía leer el conteo de RSVP pendientes de un evento ajeno.
//
// Estos tests ejercitan el backend real (express) por HTTP, con las costuras de
// Supabase inyectadas: el endpoint debe usar el JWT del llamador (RLS), devolver
// 403 si el evento no es visible y NO tocar el cliente service_role.

import http from 'http';
import { AddressInfo } from 'net';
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
    rpc: async () => ({ data: null, error: { message: 'not used in these tests' } }),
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

function fakeServiceClient(result: { data: unknown; error: unknown }): FakeServiceClient {
  const used: string[] = [];
  return {
    used,
    rpc: async () => ({ data: null, error: { message: 'not used in these tests' } }),
    from(table: string) {
      used.push(table);
      const q: any = {
        update: () => q,
        eq: () => q,
        select: async () => result,
      };
      return q;
    },
  };
}

interface Harness {
  port: number;
  userClient: FakeUserClient;
  serviceClient: FakeServiceClient;
  serviceCreations: () => number;
  userCreations: () => number;
}

async function withServer(
  opts: {
    event?: Record<string, unknown> | null;
    pending?: number | null;
    eventError?: unknown;
    guestsError?: unknown;
    rsvpResult?: { data: unknown; error: unknown };
  },
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const userClient = fakeUserClient({
    event: opts.event ?? null,
    pending: opts.pending,
    eventError: opts.eventError,
    guestsError: opts.guestsError,
  });
  const serviceClient = fakeServiceClient(opts.rsvpResult ?? { data: [], error: null });
  let serviceCreations = 0;
  let userCreations = 0;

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
    // Rate limit determinista: estos tests prueban autorización, no el cupo.
    consumeRateLimit: async () => ({
      allowed: true,
      remaining: 9,
      resetAt: new Date(Date.now() + 60_000).toISOString(),
    }),
    llm: async () => 'tres opciones',
    // El scraper no se prueba aquí; un stub evita red.
    fetchImpl: (async () => ({ ok: true, json: async () => ({ AbstractText: 'x' }) })) as any,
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
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json: any = null;
          try {
            json = buf ? JSON.parse(buf) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const AUTH = { Authorization: 'Bearer good' };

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
      expect(res.status).toBe(500);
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
    await withServer({ rsvpResult: { data: [{ id: 'g1' }], error: null } }, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'confirmed' });
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true });
      expect(h.serviceCreations()).toBe(1);
      expect(h.serviceClient.used).toEqual(['guests']);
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
