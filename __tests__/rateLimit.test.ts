// HITO 60: el rate-limit dejó de ser un Map por proceso y pasó a una RPC
// atómica en PostgreSQL (migración 0019). Estos tests ejercitan el backend real
// (express) por HTTP y fijan el contrato:
//   * la clave se envía hasheada (HMAC-SHA256 hex), nunca la IP cruda;
//   * se usan los buckets/límites correctos;
//   * `allowed=false` -> 429 con Retry-After;
//   * si el contador no responde, falla CERRADO (503), sin degradar a memoria;
//   * el cliente service_role se crea una sola vez (cacheado);
//   * /health/live y /health/ready reflejan la dependencia real.

import http from 'http';
import { AddressInfo } from 'net';
import { createApp, type AppDeps, type RateLimitDecision, type SupabaseLike } from '../functions/app';

interface RpcCall {
  fn: string;
  args?: Record<string, unknown>;
}

function serviceClientStub(opts: {
  rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
  calls?: RpcCall[];
  onCreate?: () => void;
}): SupabaseLike {
  return {
    from: () => {
      throw new Error('not used');
    },
    rpc: async (fn: string, args?: Record<string, unknown>) => {
      opts.calls?.push({ fn, args });
      return opts.rpc(fn, args);
    },
  };
}

function allowed(remaining = 9, resetInMs = 60_000): RateLimitDecision {
  return { allowed: true, remaining, resetAt: new Date(Date.now() + resetInMs).toISOString() };
}

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  json: any;
}

function request(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Res> {
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...opts.headers,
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
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function withServer(deps: AppDeps, fn: (port: number) => Promise<void>): Promise<void> {
  const server = createApp(deps).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const AUTH = { Authorization: 'Bearer good' };

function baseDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    supabaseUrl: 'http://localhost',
    supabaseAnonKey: 'anon',
    supabaseServiceKey: 'service-secret',
    rateLimitSecret: 'ratelimit-secret',
    getUser: async (token) => (token === 'good' ? { id: 'user-1' } : null),
    llm: async () => 'ok',
    fetchImpl: (async () => ({ ok: true, json: async () => ({ AbstractText: 'x' }) })) as any,
    ...overrides,
  };
}

describe('rate-limit atómico compartido (HITO 60)', () => {
  it('usa la RPC con clave hasheada y cachea el cliente service_role', async () => {
    const calls: RpcCall[] = [];
    let creations = 0;
    const client = serviceClientStub({
      calls,
      rpc: async () => ({ data: [{ allowed: true, remaining: 9, reset_at: new Date(Date.now() + 60_000).toISOString() }], error: null }),
    });

    await withServer(
      baseDeps({
        createServiceClient: () => {
          creations += 1;
          return client;
        },
      }),
      async (port) => {
        const first = await request(port, 'POST', '/ai/boundary', { body: { input: 'a' }, headers: AUTH });
        const second = await request(port, 'POST', '/ai/boundary', { body: { input: 'b' }, headers: AUTH });
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
      },
    );

    expect(creations).toBe(1);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.fn).toBe('consume_api_rate_limit');
      expect(call.args?.p_limit).toBe(10);
      expect(call.args?.p_window_seconds).toBe(60);
      expect(String(call.args?.p_key_hash)).toMatch(/^[0-9a-f]{64}$/);
    }
    // La IP cruda nunca se envía a la base.
    expect(JSON.stringify(calls)).not.toContain('127.0.0.1');
  });

  it('respeta la decisión: allowed=false devuelve 429 con Retry-After', async () => {
    let reached = 0;
    await withServer(
      baseDeps({
        consumeRateLimit: async () => ({ allowed: false, remaining: 0, resetAt: new Date(Date.now() + 30_000).toISOString() }),
        llm: async () => {
          reached += 1;
          return 'no debería';
        },
      }),
      async (port) => {
        const res = await request(port, 'POST', '/ai/boundary', { body: { input: 'a' }, headers: AUTH });
        expect(res.status).toBe(429);
        expect(res.json).toEqual({ error: 'rate_limited' });
        expect(res.headers['ratelimit-remaining']).toBe('0');
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      },
    );
    expect(reached).toBe(0);
  });

  it('si el contador falla, falla cerrado con 503 (sin cupo por proceso)', async () => {
    let reached = 0;
    await withServer(
      baseDeps({
        consumeRateLimit: async () => {
          throw new Error('storage down');
        },
        llm: async () => {
          reached += 1;
          return 'no debería';
        },
      }),
      async (port) => {
        const res = await request(port, 'POST', '/ai/boundary', { body: { input: 'a' }, headers: AUTH });
        expect(res.status).toBe(503);
        expect(res.json).toEqual({ error: 'rate_limit_unavailable' });
      },
    );
    expect(reached).toBe(0);
  });

  it('una respuesta RPC inválida también falla cerrado', async () => {
    const client = serviceClientStub({
      rpc: async () => ({ data: [{ allowed: 'yes' }], error: null }),
    });
    await withServer(baseDeps({ createServiceClient: () => client }), async (port) => {
      const res = await request(port, 'POST', '/ai/boundary', { body: { input: 'a' }, headers: AUTH });
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ error: 'rate_limit_unavailable' });
    });
  });

  it('hashea por IP: IPs distintas no comparten bucket', async () => {
    const hashes: string[] = [];
    await withServer(
      baseDeps({
        trustProxyHops: 1,
        consumeRateLimit: async (keyHash) => {
          hashes.push(keyHash);
          return allowed();
        },
      }),
      async (port) => {
        await request(port, 'POST', '/ai/boundary', { body: { input: 'a' }, headers: { ...AUTH, 'X-Forwarded-For': '203.0.113.7' } });
        await request(port, 'POST', '/ai/boundary', { body: { input: 'b' }, headers: { ...AUTH, 'X-Forwarded-For': '203.0.113.8' } });
        await request(port, 'POST', '/ai/boundary', { body: { input: 'c' }, headers: { ...AUTH, 'X-Forwarded-For': '203.0.113.7' } });
      },
    );
    expect(hashes).toHaveLength(3);
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(hashes[0]).toBe(hashes[2]);
  });

  it('/rsvp usa un bucket y límite propios', async () => {
    const calls: RpcCall[] = [];
    const client = serviceClientStub({
      calls,
      rpc: async () => ({ data: [{ allowed: true, remaining: 19, reset_at: new Date(Date.now() + 60_000).toISOString() }], error: null }),
    });
    await withServer(
      baseDeps({
        createServiceClient: () => client,
      }),
      async (port) => {
        const res = await request(port, 'POST', '/rsvp', { body: { slug: 'abcdefgh1234', status: 'confirmed' } });
        // El límite pasa; el resultado de la escritura no es el objeto de este test.
        expect(res.status).not.toBe(429);
        expect(res.status).not.toBe(503);
      },
    );
    expect(calls[0]?.fn).toBe('consume_api_rate_limit');
    expect(calls[0]?.args?.p_limit).toBe(20);
  });
});

describe('/health probes (HITO 60)', () => {
  it('/health/live responde 200 sin tocar dependencias', async () => {
    await withServer(
      baseDeps({
        createServiceClient: () => {
          throw new Error('no debería crearse');
        },
      }),
      async (port) => {
        const res = await request(port, 'GET', '/health/live');
        expect(res.status).toBe(200);
        expect(res.json).toEqual({ status: 'ok' });
      },
    );
  });

  it('/health/ready responde 200 si backend_healthcheck devuelve true', async () => {
    const client = serviceClientStub({ rpc: async () => ({ data: true, error: null }) });
    await withServer(baseDeps({ createServiceClient: () => client }), async (port) => {
      const res = await request(port, 'GET', '/health/ready');
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ status: 'ready' });
    });
  });

  it('/health/ready responde 503 si la sonda falla o miente', async () => {
    const failing = serviceClientStub({ rpc: async () => ({ data: null, error: { message: 'down' } }) });
    await withServer(baseDeps({ createServiceClient: () => failing }), async (port) => {
      const res = await request(port, 'GET', '/health/ready');
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ status: 'not_ready' });
    });
    const lying = serviceClientStub({ rpc: async () => ({ data: false, error: null }) });
    await withServer(baseDeps({ createServiceClient: () => lying }), async (port) => {
      const res = await request(port, 'GET', '/health/ready');
      expect(res.status).toBe(503);
    });
  });

  it('/health/cron responde 200 y expone solo status+reason si el job está sano', async () => {
    const calls: RpcCall[] = [];
    const client = serviceClientStub({
      calls,
      rpc: async () => ({ data: { healthy: true, reason: 'ok', schedule: '*/15 * * * *', command: 'secret' }, error: null }),
    });
    await withServer(baseDeps({ createServiceClient: () => client }), async (port) => {
      const res = await request(port, 'GET', '/health/cron');
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ status: 'ok', reason: 'ok' });
    });
    expect(calls[0]?.fn).toBe('prune_job_health');
  });

  it('/health/cron responde 503 degradado con el motivo si el job falla o falta', async () => {
    for (const reason of ['recent_failures', 'job_missing', 'pg_cron_unavailable', 'job_inactive']) {
      const client = serviceClientStub({ rpc: async () => ({ data: { healthy: false, reason }, error: null }) });
      await withServer(baseDeps({ createServiceClient: () => client }), async (port) => {
        const res = await request(port, 'GET', '/health/cron');
        expect(res.status).toBe(503);
        expect(res.json).toEqual({ status: 'degraded', reason });
      });
    }
  });

  it('/health/cron responde 503 probe_failed si la RPC falla o no devuelve objeto', async () => {
    const failing = serviceClientStub({ rpc: async () => ({ data: null, error: { message: 'down' } }) });
    await withServer(baseDeps({ createServiceClient: () => failing }), async (port) => {
      const res = await request(port, 'GET', '/health/cron');
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ status: 'unknown', reason: 'probe_failed' });
    });

    const throwing = serviceClientStub({ rpc: async () => { throw new Error('boom'); } });
    await withServer(baseDeps({ createServiceClient: () => throwing }), async (port) => {
      const res = await request(port, 'GET', '/health/cron');
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ status: 'unknown', reason: 'probe_failed' });
    });
  });
});
