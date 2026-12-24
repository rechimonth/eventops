// HITO 32: el backend `/ai/*` exige JWT. Antes el cliente no mandaba
// `Authorization`, recibía 401 y el `catch` lo convertía en mock: la UI mostraba
// datos inventados. Estos tests fijan el contrato del borde HTTP (header, cuerpo,
// refresco de sesión y clasificación de fallos) con `fetch` inyectado.

import {
  mockAiResponse,
  requestAi,
  type AiDeps,
  type AiResponse,
} from '../src/lib/aiClient';

const TOKEN = 'jwt-original';
const FRESH = 'jwt-refrescado';
const BASE = 'https://api.test';

interface Call {
  url: string;
  init: RequestInit;
}

function reply(status: number, body?: unknown): AiResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected token');
      return body;
    },
  };
}

function makeDeps(overrides: Partial<AiDeps> = {}) {
  const calls: Call[] = [];
  const deps: AiDeps = {
    apiBase: BASE,
    useMocks: false,
    getToken: async () => TOKEN,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return reply(200, { options: ['ok'] });
    },
    mockDelayMs: 0,
    ...overrides,
  };
  return { deps, calls };
}

describe('requestAi: autenticación', () => {
  it('manda el JWT de la sesión, JSON y la ruta correcta', async () => {
    const { deps, calls } = makeDeps();
    const result = await requestAi(deps, '/ai/boundary', { input: 'hola' });

    expect(result).toEqual({ ok: true, data: { options: ['ok'] }, source: 'server' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.test/ai/boundary');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ input: 'hola' });
  });

  it('sin sesión no llama al backend (nunca consulta anónima)', async () => {
    const { deps, calls } = makeDeps({ getToken: async () => null });
    const result = await requestAi(deps, '/ai/scraper', { query: 'x' });

    expect(result).toMatchObject({ ok: false, code: 'no_session' });
    expect(calls).toHaveLength(0);
  });

  it('ante un 401 refresca la sesión y reintenta una sola vez', async () => {
    let attempt = 0;
    const { deps, calls } = makeDeps({
      refreshToken: async () => FRESH,
      fetch: async (url, init) => {
        calls.push({ url, init });
        attempt += 1;
        return attempt === 1 ? reply(401, { error: 'unauthorized' }) : reply(200, { pending: 3 });
      },
    });

    const result = await requestAi(deps, '/ai/rsvp-chase', { eventId: 'evt' });

    expect(result).toEqual({ ok: true, data: { pending: 3 }, source: 'server' });
    expect(calls).toHaveLength(2);
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FRESH}`);
  });

  it('si el refresco devuelve el mismo token no reintenta y reporta unauthorized', async () => {
    const { deps, calls } = makeDeps({
      refreshToken: async () => TOKEN,
      fetch: async (url, init) => {
        calls.push({ url, init });
        return reply(401, { error: 'unauthorized' });
      },
    });

    const result = await requestAi(deps, '/ai/boundary', { input: 'x' });

    expect(result).toMatchObject({ ok: false, code: 'unauthorized', status: 401 });
    expect(calls).toHaveLength(1);
  });

  it('sin refreshToken un 401 no se reintenta', async () => {
    const { deps, calls } = makeDeps({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return reply(401);
      },
    });

    const result = await requestAi(deps, '/ai/boundary', { input: 'x' });

    expect(result).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(calls).toHaveLength(1);
  });

  it('si el refresco falla, conserva el 401 original', async () => {
    const { deps, calls } = makeDeps({
      refreshToken: async () => {
        throw new Error('refresh caído');
      },
      fetch: async (url, init) => {
        calls.push({ url, init });
        return reply(401);
      },
    });

    const result = await requestAi(deps, '/ai/boundary', { input: 'x' });

    expect(result).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(calls).toHaveLength(1);
  });
});

describe('requestAi: clasificación de fallos', () => {
  it.each([
    [403, 'forbidden'],
    [429, 'rate_limited'],
    [500, 'server'],
    [503, 'server'],
    [400, 'client'],
    [404, 'client'],
  ] as const)('HTTP %i se reporta como %s', async (status, code) => {
    const { deps } = makeDeps({ fetch: async () => reply(status) });
    const result = await requestAi(deps, '/ai/boundary', { input: 'x' });

    expect(result).toMatchObject({ ok: false, code, status });
  });

  it('distingue red caída de timeout', async () => {
    const offline = makeDeps({
      fetch: async () => {
        throw new TypeError('Network request failed');
      },
    });
    const aborted = makeDeps({
      fetch: async () => {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      },
    });

    expect(await requestAi(offline.deps, '/ai/boundary', { input: 'x' })).toMatchObject({
      ok: false,
      code: 'network',
    });
    expect(await requestAi(aborted.deps, '/ai/boundary', { input: 'x' })).toMatchObject({
      ok: false,
      code: 'timeout',
    });
  });

  it('un 2xx sin JSON válido es bad_response', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(200) });
    const result = await requestAi(deps, '/ai/boundary', { input: 'x' });

    expect(result).toMatchObject({ ok: false, code: 'bad_response', status: 200 });
  });

  it('el mensaje de error no filtra el token', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(500) });
    const result = await requestAi(deps, '/ai/boundary', { input: 'x' });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).not.toContain(TOKEN);
  });
});

describe('requestAi: mocks y configuración', () => {
  it('sin backend y sin mocks devuelve no_backend sin llamar a fetch', async () => {
    const { deps, calls } = makeDeps({ apiBase: '   ' });
    const result = await requestAi(deps, '/ai/boundary', { input: 'x' });

    expect(result).toMatchObject({ ok: false, code: 'no_backend' });
    expect(calls).toHaveLength(0);
  });

  it('sin backend con mocks devuelve respuestas marcadas y no toca la red', async () => {
    const { deps, calls } = makeDeps({ apiBase: '', useMocks: true });
    const result = await requestAi<{ mock?: true; options: string[] }>(deps, '/ai/boundary', {
      input: 'x',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('mock');
      expect(result.data.mock).toBe(true);
      expect(result.data.options).toHaveLength(3);
    }
    expect(calls).toHaveLength(0);
  });

  it('con backend, USE_MOCKS=true tampoco toca la red', async () => {
    const { deps, calls } = makeDeps({ useMocks: true });
    const result = await requestAi(deps, '/ai/scraper', { query: 'flores' });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source).toBe('mock');
    expect(calls).toHaveLength(0);
  });

  it('normaliza la barra final del base', async () => {
    const { deps, calls } = makeDeps({ apiBase: 'https://api.test///' });
    await requestAi(deps, '/ai/scraper', { query: 'x' });

    expect(calls[0].url).toBe('https://api.test/ai/scraper');
  });

  it('los mocks reflejan la entrada y se marcan como tales', () => {
    expect(mockAiResponse('/ai/scraper', { query: 'flores' })).toMatchObject({
      query: 'flores',
      mock: true,
    });
    expect(mockAiResponse('/ai/rsvp-chase', { eventId: 'evt-1' })).toMatchObject({
      eventId: 'evt-1',
      mock: true,
    });
  });
});
