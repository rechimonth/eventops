// HITO 76: contrato del borde HTTP de `POST /payments/checkout` desde la app.
//
// El backend exige JWT y devuelve 201 con `initPoint`; los fallos tienen
// significados distintos para el organizador (sin sesión ≠ sin permiso ≠ MP
// caído). Estos tests fijan el header, la URL, el refresco de sesión y cómo se
// clasifica cada respuesta, con `fetch` inyectado: sin red ni Supabase.

import {
  createPaymentCheckout,
  type CheckoutDeps,
  type CheckoutResponse,
} from '../src/lib/paymentsClient';
import type { CheckoutRequestBody } from '../src/payments/checkout';

const TOKEN = 'jwt-original';
const FRESH = 'jwt-refrescado';
const BASE = 'https://api.test';
const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';
const BODY: CheckoutRequestBody = {
  eventId: EVENT_ID,
  amount: 1500.5,
  currency: 'ARS',
  title: 'Cobro: Boda',
};

const INIT_POINT = 'https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1';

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
      return reply(201, { ok: true, preferenceId: 'pref-1', initPoint: INIT_POINT });
    },
    ...overrides,
  };
  return { deps, calls };
}

describe('createPaymentCheckout', () => {
  test('201: manda JWT al endpoint y devuelve el enlace', async () => {
    const { deps, calls } = makeDeps();
    const result = await createPaymentCheckout(deps, BODY);

    expect(result).toEqual({
      ok: true,
      data: { preferenceId: 'pref-1', initPoint: INIT_POINT, sandboxInitPoint: null },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/payments/checkout`);
    expect(calls[0].init.method).toBe('POST');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual(BODY);
  });

  test('sin backend configurado no toca la red', async () => {
    const { deps, calls } = makeDeps({ apiBase: '  ' });
    const result = await createPaymentCheckout(deps, BODY);
    expect(result).toMatchObject({ ok: false, code: 'no_backend' });
    expect(calls).toHaveLength(0);
  });

  test('sin sesión no toca la red', async () => {
    const { deps, calls } = makeDeps({ getToken: async () => null });
    const result = await createPaymentCheckout(deps, BODY);
    expect(result).toMatchObject({ ok: false, code: 'no_session' });
    expect(calls).toHaveLength(0);
  });

  test('401 refresca la sesión y reintenta una sola vez', async () => {
    let attempt = 0;
    const { deps, calls } = makeDeps({
      fetch: async (url, init) => {
        const call = { url, init };
        calls.push(call);
        attempt += 1;
        if (attempt === 1) return reply(401, { ok: false });
        return reply(201, { initPoint: INIT_POINT });
      },
      refreshToken: async () => FRESH,
    });
    const result = await createPaymentCheckout(deps, BODY);

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FRESH}`);
  });

  test('401 sin sesión refrescada no reintenta', async () => {
    const { deps, calls } = makeDeps({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return reply(401, { ok: false });
      },
    });
    const result = await createPaymentCheckout(deps, BODY);
    expect(result).toMatchObject({ ok: false, code: 'unauthorized', status: 401 });
    expect(calls).toHaveLength(1);
  });

  test('403: el evento no es del usuario', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(403, { ok: false, error: 'forbidden' }) });
    expect(await createPaymentCheckout(deps, BODY)).toMatchObject({
      ok: false,
      code: 'forbidden',
      status: 403,
    });
  });

  test('400: conserva el motivo del servidor para elegir el texto', async () => {
    const { deps } = makeDeps({
      fetch: async () => reply(400, { ok: false, error: 'invalid_currency' }),
    });
    const result = await createPaymentCheckout(deps, BODY);
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid_request',
      status: 400,
      reason: 'invalid_currency',
    });
    if (!result.ok) expect(result.message).toContain('ISO 4217');
  });

  test('400 sin cuerpo JSON no rompe el mapeo', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(400) });
    expect(await createPaymentCheckout(deps, BODY)).toMatchObject({
      ok: false,
      code: 'invalid_request',
      status: 400,
    });
  });

  test('429 se distingue para no invitar a reintentar en bucle', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(429, {}) });
    expect(await createPaymentCheckout(deps, BODY)).toMatchObject({
      ok: false,
      code: 'rate_limited',
    });
  });

  test('502 y 503 son "reintentá más tarde"', async () => {
    for (const status of [502, 503]) {
      const { deps } = makeDeps({ fetch: async () => reply(status, { error: 'checkout_unavailable' }) });
      const result = await createPaymentCheckout(deps, BODY);
      expect(result).toMatchObject({ ok: false, code: 'unavailable', status });
    }
  });

  test('500 es fallo del servidor, otro 4xx es cliente', async () => {
    const server = makeDeps({ fetch: async () => reply(500, {}) });
    expect(await createPaymentCheckout(server.deps, BODY)).toMatchObject({
      ok: false,
      code: 'server',
    });

    const client = makeDeps({ fetch: async () => reply(404, {}) });
    expect(await createPaymentCheckout(client.deps, BODY)).toMatchObject({
      ok: false,
      code: 'client',
    });
  });

  test('201 sin init_point https es bad_response', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(201, { initPoint: 'http://mp.test/x' }) });
    expect(await createPaymentCheckout(deps, BODY)).toMatchObject({
      ok: false,
      code: 'bad_response',
    });
  });

  test('201 sin JSON válido es bad_response', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(201) });
    expect(await createPaymentCheckout(deps, BODY)).toMatchObject({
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
    expect(await createPaymentCheckout(deps, BODY)).toMatchObject({ ok: false, code: 'network' });
  });

  test('abort es timeout', async () => {
    const { deps } = makeDeps({
      fetch: async () => {
        const error = new Error('Aborted');
        error.name = 'AbortError';
        throw error;
      },
    });
    expect(await createPaymentCheckout(deps, BODY)).toMatchObject({ ok: false, code: 'timeout' });
  });

  test('la barra final del base no duplica la ruta', async () => {
    const { deps, calls } = makeDeps({ apiBase: `${BASE}/` });
    await createPaymentCheckout(deps, BODY);
    expect(calls[0].url).toBe(`${BASE}/payments/checkout`);
  });
});
