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
  rpcCalls: { fn: string; args: unknown }[];
  updates: { table: string; payload: Record<string, unknown> }[];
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

function fakeServiceClient(opts: {
  rsvpResult?: { data: unknown; error: unknown };
  invitationRpc?: { data: unknown; error: unknown };
  /** Respuesta de `rsvp_by_slug`; por defecto 1 fila actualizada. */
  rsvpRpc?: { data: unknown; error: unknown };
}): FakeServiceClient {
  const used: string[] = [];
  const rpcCalls: { fn: string; args: unknown }[] = [];
  const updates: { table: string; payload: Record<string, unknown> }[] = [];
  return {
    used,
    rpcCalls,
    updates,
    rpc: async (fn: string, args?: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (fn === 'rsvp_by_slug') return opts.rsvpRpc ?? { data: 1, error: null };
      return opts.invitationRpc ?? { data: null, error: { message: 'not used in these tests' } };
    },
    from(table: string) {
      used.push(table);
      const q: any = {
        update: (payload: Record<string, unknown>) => {
          updates.push({ table, payload });
          return q;
        },
        eq: () => q,
        select: async () => opts.rsvpResult ?? { data: [], error: null },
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
    invitationRpc?: { data: unknown; error: unknown };
    rsvpRpc?: { data: unknown; error: unknown };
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
    rsvpResult: opts.rsvpResult ?? { data: [], error: null },
    invitationRpc: opts.invitationRpc,
    rsvpRpc: opts.rsvpRpc,
  });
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

function get(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers },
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
    req.end();
  });
}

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

  // HITO 99: el refactor a `createApp` (HITO 47) reescribió `POST /rsvp` como
  // un UPDATE directo sobre `guests` y perdió la RPC `rsvp_by_slug` (0012).
  // Los tests de entonces sólo miraban el payload del UPDATE, así que el
  // retroceso pasó desapercibido: sin la función, un invitado con el reloj
  // adelantado volvía a recibir 404 y perdía su confirmación, y `last_writer`
  // dejaba de marcar el origen público. Estos tests fijan la costura real.
  it('/rsvp escribe por la RPC `rsvp_by_slug`, no con un UPDATE de tabla', async () => {
    await withServer({}, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'confirmed' });

      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true });
      expect(h.serviceCreations()).toBe(1);
      expect(h.userCreations()).toBe(0);
      expect(h.serviceClient.rpcCalls).toEqual([
        {
          fn: 'rsvp_by_slug',
          args: { p_slug: 'abcdefgh1234', p_status: 'confirmed', p_dietary: null },
        },
      ]);
      // Un UPDATE directo saltearía el reloj monotónico, `last_writer` y la
      // guarda de eventos borrados de 0012, y es exactamente lo que regresionó.
      expect(h.serviceClient.used).toEqual([]);
      expect(h.serviceClient.updates).toEqual([]);
    });
  });

  it('/rsvp rechaza un slug inválido sin tocar la base', async () => {
    await withServer({}, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'bad', status: 'confirmed' });
      expect(res.status).toBe(400);
      expect(h.serviceCreations()).toBe(0);
    });
  });

  // HITO 63: la pantalla pública omite `dietary` cuando el invitado no escribe
  // nada. `p_dietary: null` conserva la dieta que el invitado ya había dejado;
  // mandar '' la borraba.
  it('/rsvp sin dieta manda `p_dietary: null` (no pisa la dieta guardada)', async () => {
    await withServer({}, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'confirmed' });

      expect(res.status).toBe(200);
      expect(h.serviceClient.rpcCalls).toHaveLength(1);
      expect((h.serviceClient.rpcCalls[0].args as Record<string, unknown>).p_dietary).toBeNull();
    });
  });

  it('/rsvp con dieta la manda; un tipo raro se descarta', async () => {
    await withServer({}, async (h) => {
      await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'declined', dietary: 'celíaco' });
      await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'declined', dietary: 42 });

      const args = h.serviceClient.rpcCalls.map((c) => c.args as Record<string, unknown>);
      expect(args.map((a) => a.p_dietary)).toEqual(['celíaco', null]);
      expect(args.map((a) => a.p_status)).toEqual(['declined', 'declined']);
    });
  });

  it('/rsvp devuelve 404 cuando la RPC no actualiza ninguna fila', async () => {
    await withServer({ rsvpRpc: { data: 0, error: null } }, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'confirmed' });
      expect(res.status).toBe(404);
      expect(res.json).toEqual({ ok: false });
    });
  });

  it('/rsvp devuelve 500 si la RPC falla (no finge 404)', async () => {
    await withServer({ rsvpRpc: { data: null, error: { message: 'rpc down' } } }, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'confirmed' });
      expect(res.status).toBe(500);
      expect(res.json).toEqual({ ok: false });
    });
  });

  it('/rsvp no interpreta una respuesta sin contador como "no existe"', async () => {
    await withServer({ rsvpRpc: { data: { updated: 1 }, error: null } }, async (h) => {
      const res = await post(h.port, '/rsvp', { slug: 'abcdefgh1234', status: 'confirmed' });
      expect(res.status).toBe(500);
    });
  });
});

describe('GET /rsvp/:slug: lectura pública por capability (HITO 61)', () => {
  const SLUG = 'abcdefgh1234';
  const ROW = {
    guest_name: 'Ana Pérez',
    event_name: 'Boda Ana & Leo',
    event_date: '2026-12-31T21:00:00.000Z',
    venue: 'Salón Azul',
    table_id: 'M2',
    rsvp_status: 'pending',
  };

  it('slug inválido devuelve 400 sin crear clientes ni llamar a la RPC', async () => {
    await withServer({}, async (h) => {
      const res = await get(h.port, '/rsvp/bad');
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false, error: 'invalid_invitation' });
      expect(h.serviceCreations()).toBe(0);
      expect(h.userCreations()).toBe(0);
    });
  });

  it('sin JWT (público) devuelve solo la lista blanca y usa service_role', async () => {
    await withServer({ invitationRpc: { data: [ROW], error: null } }, async (h) => {
      const res = await get(h.port, `/rsvp/${SLUG}`);
      expect(res.status).toBe(200);
      expect(res.json).toEqual({
        ok: true,
        invitation: {
          guestName: 'Ana Pérez',
          eventName: 'Boda Ana & Leo',
          eventDate: '2026-12-31T21:00:00.000Z',
          venue: 'Salón Azul',
          tableId: 'M2',
          rsvpStatus: 'pending',
        },
      });
      // Solo service_role, nunca el cliente del usuario; la RPC recibe el slug.
      expect(h.serviceCreations()).toBe(1);
      expect(h.userCreations()).toBe(0);
      expect(h.serviceClient.rpcCalls).toEqual([
        { fn: 'guest_invitation_by_slug', args: { p_slug: SLUG } },
      ]);
      expect(h.serviceClient.used).toEqual([]);
    });
  });

  it('no reenvía columnas extra que devuelva la base', async () => {
    const leaky = { ...ROW, phone: '+54 11 5555', invite_slug: SLUG, dietary: 'vegano' };
    await withServer({ invitationRpc: { data: [leaky], error: null } }, async (h) => {
      const res = await get(h.port, `/rsvp/${SLUG}`);
      expect(res.status).toBe(200);
      expect(Object.keys(res.json.invitation).sort()).toEqual(
        ['eventDate', 'eventName', 'guestName', 'rsvpStatus', 'tableId', 'venue'],
      );
      expect(res.json.invitation.phone).toBeUndefined();
      expect(res.json.invitation.invite_slug).toBeUndefined();
      expect(res.json.invitation.dietary).toBeUndefined();
    });
  });

  it('slug desconocido (0 filas) devuelve 404', async () => {
    await withServer({ invitationRpc: { data: [], error: null } }, async (h) => {
      const res = await get(h.port, `/rsvp/${SLUG}`);
      expect(res.status).toBe(404);
      expect(res.json).toEqual({ ok: false, error: 'invitation_not_found' });
    });
  });

  it('error de la RPC devuelve 503 (no 404, no finge vacío)', async () => {
    await withServer(
      { invitationRpc: { data: null, error: { message: 'rpc down' } } },
      async (h) => {
        const res = await get(h.port, `/rsvp/${SLUG}`);
        expect(res.status).toBe(503);
        expect(res.json).toEqual({ ok: false, error: 'invitation_temporarily_unavailable' });
      },
    );
  });

  it('una fila con forma inválida devuelve 503 en vez de filtrar datos', async () => {
    const bad = { ...ROW, rsvp_status: 'maybe' };
    await withServer({ invitationRpc: { data: [bad], error: null } }, async (h) => {
      const res = await get(h.port, `/rsvp/${SLUG}`);
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ ok: false, error: 'invitation_temporarily_unavailable' });
    });
  });
});
