// HITO 78: contrato del borde HTTP de `POST /payments/reconcile` desde la app.
//
// Igual que el checkout, el backend exige JWT y devuelve 200 con conteos; los
// fallos tienen significados distintos para el organizador. Estos tests fijan el
// header, la URL, el refresco de sesión y cómo se clasifica cada respuesta, con
// `fetch` inyectado: sin red ni Supabase.

import {
  reconcileEventPayments,
  type CheckoutDeps,
  type CheckoutResponse,
} from '../src/lib/paymentsClient';
import type { ReconcileRequestBody } from '../src/payments/reconcile';

const TOKEN = 'jwt-original';
const FRESH = 'jwt-refrescado';
const BASE = 'https://api.test';
const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';
const BODY: ReconcileRequestBody = { eventId: EVENT_ID };
const OK = { ok: true, found: 5, applied: 2, failed: 1, foreign: 0, skipped: 1 };

interface Call {
  url: string;
  init: RequestInit;
}

function reply(status: number, body?: unknown): CheckoutResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected token');
      return body;
    },
  };
}

function makeDeps(overrides: Partial<CheckoutDeps> = {}) {
  const calls: Call[] = [];
  const deps: CheckoutDeps = {
    apiBase: BASE,
    getToken: async () => TOKEN,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return reply(200, OK);
    },
    ...overrides,
  };
  return { deps, calls };
}

describe('reconcileEventPayments', () => {
  test('200: manda JWT al endpoint y devuelve los conteos', async () => {
    const { deps, calls } = makeDeps();
    const result = await reconcileEventPayments(deps, BODY);

    expect(result).toEqual({
      ok: true,
      data: {
        found: 5,
        applied: 2,
        failed: 1,
        foreign: 0,
        skipped: 1,
        truncated: false,
        nextOffset: null,
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/payments/reconcile`);
    expect(calls[0].init.method).toBe('POST');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual(BODY);
  });

  test('200 truncado: la revisión incompleta llega a la UI', async () => {
    const { deps } = makeDeps({
      fetch: async () => reply(200, { ...OK, truncated: true }),
    });
    const result = await reconcileEventPayments(deps, BODY);
    expect(result).toMatchObject({ ok: true, data: { truncated: true } });
  });

  test('sin backend configurado no toca la red', async () => {
    const { deps, calls } = makeDeps({ apiBase: '  ' });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({ ok: false, code: 'no_backend' });
    expect(calls).toHaveLength(0);
  });

  test('sin sesión no toca la red', async () => {
    const { deps, calls } = makeDeps({ getToken: async () => null });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({ ok: false, code: 'no_session' });
    expect(calls).toHaveLength(0);
  });

  test('401 refresca la sesión y reintenta una sola vez', async () => {
    let attempt = 0;
    const { deps, calls } = makeDeps({
      fetch: async (url, init) => {
        calls.push({ url, init });
        attempt += 1;
        if (attempt === 1) return reply(401, { ok: false });
        return reply(200, OK);
      },
      refreshToken: async () => FRESH,
    });
    const result = await reconcileEventPayments(deps, BODY);

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FRESH}`);
  });

  test('401 sin sesión refrescada no reintenta', async () => {
    const { deps, calls } = makeDeps({ fetch: async (url, init) => {
      calls.push({ url, init });
      return reply(401, { ok: false });
    } });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({
      ok: false,
      code: 'unauthorized',
      status: 401,
    });
    expect(calls).toHaveLength(1);
  });

  test('403: el evento no es del usuario', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(403, { error: 'forbidden' }) });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({
      ok: false,
      code: 'forbidden',
      status: 403,
    });
  });

  test('400 se clasifica como evento inválido', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(400, { error: 'invalid_event_id' }) });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({
      ok: false,
      code: 'invalid_event_id',
      status: 400,
    });
  });

  test('429 se distingue para no reintentar en bucle', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(429, {}) });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({
      ok: false,
      code: 'rate_limited',
    });
  });

  test('502 y 503 son "reintentá más tarde"', async () => {
    for (const status of [502, 503]) {
      const { deps } = makeDeps({ fetch: async () => reply(status, { error: 'reconcile_unavailable' }) });
      expect(await reconcileEventPayments(deps, BODY)).toMatchObject({
        ok: false,
        code: 'unavailable',
        status,
      });
    }
  });

  test('500 es fallo del servidor, otro 4xx es cliente', async () => {
    const server = makeDeps({ fetch: async () => reply(500, {}) });
    expect(await reconcileEventPayments(server.deps, BODY)).toMatchObject({
      ok: false,
      code: 'server',
    });

    const client = makeDeps({ fetch: async () => reply(404, {}) });
    expect(await reconcileEventPayments(client.deps, BODY)).toMatchObject({
      ok: false,
      code: 'client',
    });
  });

  test('200 con conteos incompletos es bad_response', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(200, { found: 3 }) });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({
      ok: false,
      code: 'bad_response',
    });
  });

  test('200 sin JSON válido es bad_response', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(200) });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({
      ok: false,
      code: 'bad_response',
    });
  });

  test('fetch rechazado es network', async () => {
    const { deps } = makeDeps({
      fetch: async () => {
        throw new TypeError('Network request failed');
      },
    });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({ ok: false, code: 'network' });
  });

  test('abort es timeout', async () => {
    const { deps } = makeDeps({
      fetch: async () => {
        const error = new Error('Aborted');
        error.name = 'AbortError';
        throw error;
      },
    });
    expect(await reconcileEventPayments(deps, BODY)).toMatchObject({ ok: false, code: 'timeout' });
  });

  test('la barra final del base no duplica la ruta', async () => {
    const { deps, calls } = makeDeps({ apiBase: `${BASE}/` });
    await reconcileEventPayments(deps, BODY);
    expect(calls[0].url).toBe(`${BASE}/payments/reconcile`);
  });
});
