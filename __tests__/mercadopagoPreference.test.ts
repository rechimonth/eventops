// HITO 75: checkout propio del organizador.
//
// Cubre dos capas sin red real:
// - el constructor puro del payload de preferencia (validación estricta y
//   `external_reference = event_id`);
// - el cliente `createMercadoPagoPreference` con `fetch` inyectado.

import {
  buildPreferencePayload,
  DEFAULT_PREFERENCE_TITLE,
  PREFERENCE_MAX_AMOUNT,
  type PreferencePayload,
} from '../functions/mercadopagoPreference';
import { createMercadoPagoPreference } from '../functions/mercadopagoClient';

const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';

describe('buildPreferencePayload (puro)', () => {
  const base = { eventId: EVENT_ID, title: 'Reserva', amount: 1500.5, currency: 'ars' };

  it('arma un payload válido con external_reference = event_id', () => {
    const res = buildPreferencePayload(base);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');
    expect(res.payload.external_reference).toBe(EVENT_ID);
    expect(res.payload.items).toEqual([
      { title: 'Reserva', quantity: 1, unit_price: 1500.5, currency_id: 'ARS' },
    ]);
    // Sin URLs configuradas no se inventan campos.
    expect(res.payload.notification_url).toBeUndefined();
    expect(res.payload.back_urls).toBeUndefined();
    expect(res.payload.auto_return).toBeUndefined();
  });

  it('redondea el importe a 2 decimales y acepta string numérico', () => {
    const res = buildPreferencePayload({ ...base, amount: '10.005' });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');
    expect(res.payload.items[0].unit_price).toBe(10.01);
  });

  it('rechaza event_id que no es uuid', () => {
    expect(buildPreferencePayload({ ...base, eventId: 'evento-1' })).toEqual({
      ok: false,
      reason: 'invalid_event_id',
    });
  });

  it('rechaza importes no positivos, NaN o por encima del techo', () => {
    for (const amount of [0, -5, 'abc', NaN, PREFERENCE_MAX_AMOUNT + 1]) {
      expect(buildPreferencePayload({ ...base, amount })).toEqual({
        ok: false,
        reason: 'invalid_amount',
      });
    }
  });

  it('rechaza moneda que no es ISO 4217 de 3 letras', () => {
    expect(buildPreferencePayload({ ...base, currency: 'pesos' })).toEqual({
      ok: false,
      reason: 'invalid_currency',
    });
  });

  it('rechaza título vacío o demasiado largo', () => {
    expect(buildPreferencePayload({ ...base, title: '   ' })).toEqual({
      ok: false,
      reason: 'invalid_title',
    });
    expect(buildPreferencePayload({ ...base, title: 'x'.repeat(201) })).toEqual({
      ok: false,
      reason: 'invalid_title',
    });
  });

  it('exige https en notificationUrl y backUrl', () => {
    expect(buildPreferencePayload({ ...base, notificationUrl: 'http://mp.example/hook' })).toEqual({
      ok: false,
      reason: 'invalid_notification_url',
    });
    expect(buildPreferencePayload({ ...base, backUrl: 'ftp://x' })).toEqual({
      ok: false,
      reason: 'invalid_back_url',
    });
  });

  it('incluye notification_url y back_urls/auto_return cuando vienen URLs https', () => {
    const res = buildPreferencePayload({
      ...base,
      notificationUrl: 'https://ops.example/webhooks/mercadopago',
      backUrl: 'https://ops.example/gracias',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');
    const payload: PreferencePayload = res.payload;
    expect(payload.notification_url).toBe('https://ops.example/webhooks/mercadopago');
    expect(payload.back_urls).toEqual({
      success: 'https://ops.example/gracias',
      failure: 'https://ops.example/gracias',
      pending: 'https://ops.example/gracias',
    });
    expect(payload.auto_return).toBe('approved');
  });

  it('expone un título por defecto razonable', () => {
    expect(DEFAULT_PREFERENCE_TITLE.length).toBeGreaterThan(0);
  });
});

describe('createMercadoPagoPreference (fetch inyectado)', () => {
  const payload = { external_reference: EVENT_ID, items: [] };

  it('sin token no llama a la red y reporta missing_token', async () => {
    let called = false;
    const res = await createMercadoPagoPreference({
      payload,
      accessToken: '   ',
      fetchImpl: (async () => {
        called = true;
        return { ok: true, json: async () => ({}) } as any;
      }) as any,
    });
    expect(res).toEqual({ ok: false, reason: 'missing_token' });
    expect(called).toBe(false);
  });

  it('crea la preferencia y devuelve id + init_point', async () => {
    let url = '';
    let init: any;
    const fetchImpl = (async (input: any, initArg: any) => {
      url = String(input);
      init = initArg;
      return {
        ok: true,
        status: 201,
        json: async () => ({
          id: 'pref-123',
          init_point: 'https://www.mercadopago.com/checkout/v1/redirect?pref=pref-123',
          sandbox_init_point: 'https://sandbox.mercadopago.com/checkout?pref=pref-123',
        }),
      } as any;
    }) as any;

    const res = await createMercadoPagoPreference({ payload, accessToken: 'tok', fetchImpl });
    expect(res).toEqual({
      ok: true,
      preferenceId: 'pref-123',
      initPoint: 'https://www.mercadopago.com/checkout/v1/redirect?pref=pref-123',
      sandboxInitPoint: 'https://sandbox.mercadopago.com/checkout?pref=pref-123',
    });
    expect(url).toMatch(/\/checkout\/preferences$/);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual(payload);
  });

  it('trata una respuesta sin init_point como inválida', async () => {
    const res = await createMercadoPagoPreference({
      payload,
      accessToken: 'tok',
      fetchImpl: (async () => ({ ok: true, json: async () => ({ id: 'p' }) } as any)) as any,
    });
    expect(res).toEqual({ ok: false, reason: 'invalid_response' });
  });

  it('mapea un upstream no-2xx a upstream_error', async () => {
    const res = await createMercadoPagoPreference({
      payload,
      accessToken: 'tok',
      fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) } as any)) as any,
    });
    expect(res).toEqual({ ok: false, reason: 'upstream_error' });
  });

  it('mapea un fetch que lanza a upstream_error y un abort a timeout', async () => {
    const thrown = await createMercadoPagoPreference({
      payload,
      accessToken: 'tok',
      fetchImpl: (async () => {
        throw new Error('boom');
      }) as any,
    });
    expect(thrown).toEqual({ ok: false, reason: 'upstream_error' });

    const aborted = await createMercadoPagoPreference({
      payload,
      accessToken: 'tok',
      fetchImpl: (async () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }) as any,
    });
    expect(aborted).toEqual({ ok: false, reason: 'timeout' });
  });
});
