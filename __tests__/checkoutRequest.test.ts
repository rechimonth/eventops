// HITO 76: el "Generar cobro" del panel.
//
// El organizador escribe el importe a mano y la respuesta de Mercado Pago llega
// por red. Estas funciones puras fijan: qué se acepta como importe (sin
// redondear en silencio), qué se manda al backend, qué se considera un 201
// válido y qué texto se comparte.

import {
  CHECKOUT_CURRENCIES,
  MAX_CHECKOUT_AMOUNT,
  buildCheckoutRequest,
  buildCheckoutShare,
  checkoutErrorMessage,
  parseAmountInput,
  parseCheckoutResponse,
} from '../src/payments/checkout';

const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';

describe('parseAmountInput', () => {
  test('entero simple', () => {
    expect(parseAmountInput('15000')).toEqual({ ok: true, amount: 15000 });
  });

  test('coma decimal (formato local)', () => {
    expect(parseAmountInput('1500,50')).toEqual({ ok: true, amount: 1500.5 });
  });

  test('punto decimal', () => {
    expect(parseAmountInput('1500.5')).toEqual({ ok: true, amount: 1500.5 });
  });

  test('agrupación de miles con punto y decimal con coma', () => {
    expect(parseAmountInput('$ 1.234.567,89')).toEqual({ ok: true, amount: 1234567.89 });
  });

  test('agrupación de miles con coma y decimal con punto', () => {
    expect(parseAmountInput('1,234,567.89')).toEqual({ ok: true, amount: 1234567.89 });
  });

  test('varios separadores iguales son miles, sin decimales', () => {
    expect(parseAmountInput('1.500.000')).toEqual({ ok: true, amount: 1500000 });
  });

  test('un separador único con 3 dígitos es miles (1.500 son 1500) y el preview lo muestra', () => {
    expect(parseAmountInput('1.500')).toEqual({ ok: true, amount: 1500 });
    expect(parseAmountInput('15.000,00')).toEqual({ ok: true, amount: 15000 });
    expect(parseAmountInput('1,5')).toEqual({ ok: true, amount: 1.5 });
    expect(parseAmountInput('10,999')).toEqual({ ok: true, amount: 10999 });
  });

  test('espacios y NBSP se ignoran', () => {
    expect(parseAmountInput(' 2\u00a0500,25 ')).toEqual({ ok: true, amount: 2500.25 });
  });

  test('vacío se distingue de inválido', () => {
    expect(parseAmountInput('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(parseAmountInput(null)).toEqual({ ok: false, reason: 'empty' });
  });

  test('más de dos decimales se rechaza en vez de redondear', () => {
    expect(parseAmountInput('10,9999')).toEqual({ ok: false, reason: 'invalid_amount' });
    expect(parseAmountInput('10.9999')).toEqual({ ok: false, reason: 'invalid_amount' });
  });

  test('cero y negativos no son importes de cobro', () => {
    expect(parseAmountInput('0')).toEqual({ ok: false, reason: 'invalid_amount' });
    expect(parseAmountInput('0,00')).toEqual({ ok: false, reason: 'invalid_amount' });
    expect(parseAmountInput('-20')).toEqual({ ok: false, reason: 'invalid_amount' });
  });

  test('texto y separadores mal puestos se rechazan', () => {
    expect(parseAmountInput('mil pesos')).toEqual({ ok: false, reason: 'invalid_amount' });
    expect(parseAmountInput('12.34.567')).toEqual({ ok: false, reason: 'invalid_amount' });
    expect(parseAmountInput('1500,')).toEqual({ ok: false, reason: 'invalid_amount' });
    expect(parseAmountInput(',50')).toEqual({ ok: false, reason: 'invalid_amount' });
  });

  test('por encima del techo de numeric(12,2)', () => {
    expect(parseAmountInput('99999999999')).toEqual({ ok: false, reason: 'too_large' });
    expect(parseAmountInput(String(MAX_CHECKOUT_AMOUNT))).toEqual({
      ok: true,
      amount: MAX_CHECKOUT_AMOUNT,
    });
  });
});

describe('buildCheckoutRequest', () => {
  test('arma el cuerpo con el título derivado del evento', () => {
    expect(
      buildCheckoutRequest({
        eventId: EVENT_ID,
        amount: '1.500,50',
        currency: 'ars',
        eventName: '  Boda  de  Ana ',
      }),
    ).toEqual({
      ok: true,
      body: {
        eventId: EVENT_ID,
        amount: 1500.5,
        currency: 'ARS',
        title: 'Cobro: Boda de Ana',
      },
    });
  });

  test('sin nombre ni título usa un título por defecto', () => {
    const built = buildCheckoutRequest({ eventId: EVENT_ID, amount: 10, currency: 'USD' });
    expect(built.ok && built.body.title).toBe('Cobro de evento');
  });

  test('un título explícito gana sobre el del evento', () => {
    const built = buildCheckoutRequest({
      eventId: EVENT_ID,
      amount: 10,
      currency: 'USD',
      title: 'Seña salón',
      eventName: 'Boda',
    });
    expect(built.ok && built.body.title).toBe('Seña salón');
  });

  test('nunca escribe external_reference: lo agrega el backend', () => {
    const built = buildCheckoutRequest({ eventId: EVENT_ID, amount: 10, currency: 'USD' });
    expect(built.ok).toBe(true);
    if (built.ok) expect(Object.keys(built.body).sort()).toEqual(['amount', 'currency', 'eventId', 'title']);
  });

  test('eventId que no es uuid', () => {
    const built = buildCheckoutRequest({ eventId: 'no-es-uuid', amount: 10, currency: 'USD' });
    expect(built).toMatchObject({ ok: false, code: 'invalid_event_id' });
  });

  test('importe inválido distingue el techo', () => {
    expect(
      buildCheckoutRequest({ eventId: EVENT_ID, amount: '0', currency: 'USD' }),
    ).toMatchObject({ ok: false, code: 'invalid_amount' });
    const tooLarge = buildCheckoutRequest({
      eventId: EVENT_ID,
      amount: '99999999999',
      currency: 'USD',
    });
    expect(tooLarge).toMatchObject({ ok: false, code: 'invalid_amount' });
    if (!tooLarge.ok) expect(tooLarge.message).toContain('9.999.999.999,99');
  });

  test('moneda fuera de ISO 4217', () => {
    expect(
      buildCheckoutRequest({ eventId: EVENT_ID, amount: 10, currency: 'PESOS' }),
    ).toMatchObject({ ok: false, code: 'invalid_currency' });
    expect(buildCheckoutRequest({ eventId: EVENT_ID, amount: 10, currency: '' })).toMatchObject({
      ok: false,
      code: 'invalid_currency',
    });
  });

  test('la lista de la UI son monedas de 3 letras', () => {
    for (const currency of CHECKOUT_CURRENCIES) {
      expect(currency.code).toMatch(/^[A-Z]{3}$/);
    }
  });
});

describe('parseCheckoutResponse', () => {
  const ok201 = {
    ok: true,
    preferenceId: 'pref-1',
    initPoint: 'https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1',
    sandboxInitPoint: 'https://sandbox.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1',
  };

  test('201 completo', () => {
    expect(parseCheckoutResponse(ok201)).toEqual({
      ok: true,
      data: {
        preferenceId: 'pref-1',
        initPoint: ok201.initPoint,
        sandboxInitPoint: ok201.sandboxInitPoint,
      },
    });
  });

  test('sin sandbox ni preferenceId sigue siendo válido', () => {
    const parsed = parseCheckoutResponse({ initPoint: ok201.initPoint });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.preferenceId).toBeNull();
      expect(parsed.data.sandboxInitPoint).toBeNull();
    }
  });

  test('un init_point que no es https no se comparte', () => {
    expect(parseCheckoutResponse({ initPoint: 'http://mp.test/x' })).toMatchObject({
      ok: false,
      code: 'bad_response',
    });
    expect(parseCheckoutResponse({ initPoint: 'no-es-url' })).toMatchObject({
      ok: false,
      code: 'bad_response',
    });
    expect(parseCheckoutResponse({})).toMatchObject({ ok: false, code: 'bad_response' });
    expect(parseCheckoutResponse(null)).toMatchObject({ ok: false, code: 'bad_response' });
  });

  test('un sandbox mal formado no invalida el enlace principal', () => {
    const parsed = parseCheckoutResponse({
      initPoint: ok201.initPoint,
      sandboxInitPoint: 'http://sandbox.test/x',
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.data.sandboxInitPoint).toBeNull();
  });
});

describe('buildCheckoutShare', () => {
  test('incluye importe, evento y enlace', () => {
    const shared = buildCheckoutShare({
      link: 'https://mp.test/abc',
      amount: 1500.5,
      currency: 'ARS',
      eventName: 'Boda de Ana',
    });
    expect(shared.title).toBe('Cobro para Boda de Ana');
    expect(shared.message).toBe(
      'Para pagar ARS 1.500,50 de Boda de Ana usá este enlace: https://mp.test/abc',
    );
  });

  test('sin evento el texto sigue siendo claro', () => {
    const shared = buildCheckoutShare({ link: 'https://mp.test/abc', amount: 10, currency: 'USD' });
    expect(shared.title).toBe('Cobro');
    expect(shared.message).toBe('Para pagar USD 10,00 usá este enlace: https://mp.test/abc');
  });
});

describe('checkoutErrorMessage', () => {
  test('el motivo del 400 manda sobre el genérico', () => {
    expect(checkoutErrorMessage('invalid_request', 'invalid_currency')).toBe(
      'Elegí una moneda de 3 letras (ISO 4217).',
    );
  });

  test('un motivo desconocido cae al texto genérico', () => {
    expect(checkoutErrorMessage('invalid_request', 'internal')).toBe(
      'El backend rechazó los datos del cobro.',
    );
    expect(checkoutErrorMessage('invalid_request')).toBe(
      'El backend rechazó los datos del cobro.',
    );
  });

  test('los códigos de transporte tienen su propio texto', () => {
    expect(checkoutErrorMessage('unavailable')).toContain('Mercado Pago');
    expect(checkoutErrorMessage('no_session')).toContain('Iniciá sesión');
    expect(checkoutErrorMessage('forbidden')).toContain('dueño');
  });
});
