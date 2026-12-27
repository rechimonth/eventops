// HITO 78: validación y presentación de `POST /payments/reconcile`.
//
// El servidor verifica propiedad con RLS; acá se fija que la app no mande un
// evento inválido, que no lea un 200 incompleto como "0 nuevos" y que el resumen
// diga la verdad (incluidos errores/ilegibles/ajenos, que no se ocultan).

import {
  RECONCILE_ERROR_TEXT,
  buildReconcileRequest,
  parseReconcileResponse,
  reconcileSummaryText,
  type ReconcileResult,
} from '../src/payments/reconcile';

const EVENT_ID = '0b6f2c1e-9a4d-4c3b-8e21-7f5a1d2c3b4a';

describe('buildReconcileRequest', () => {
  test('uuid válido arma { eventId } y recorta espacios', () => {
    expect(buildReconcileRequest({ eventId: `  ${EVENT_ID}  ` })).toEqual({
      ok: true,
      body: { eventId: EVENT_ID },
    });
  });

  test.each([
    ['vacío', ''],
    ['no uuid', 'evento-1'],
    ['número', 123],
    ['ausente', undefined],
    ['null', null],
  ])('rechaza evento %s con invalid_event_id', (_label, value) => {
    const result = buildReconcileRequest({ eventId: value });
    expect(result).toMatchObject({ ok: false, code: 'invalid_event_id' });
    if (!result.ok) expect(result.message).toBe(RECONCILE_ERROR_TEXT.invalid_event_id);
  });
});

describe('parseReconcileResponse', () => {
  const full = { ok: true, found: 5, applied: 2, failed: 1, foreign: 0, skipped: 1 };

  test('200 completo devuelve los conteos', () => {
    expect(parseReconcileResponse(full)).toEqual({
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
  });

  test('nextOffset presente se conserva (HITO 83)', () => {
    expect(parseReconcileResponse({ ...full, truncated: true, nextOffset: 1000 })).toMatchObject({
      ok: true,
      data: { truncated: true, nextOffset: 1000 },
    });
  });

  test.each([
    ['string', '1000'],
    ['negativo', -1],
    ['decimal', 1.5],
    ['null', null],
  ])('nextOffset %s → bad_response', (_label, value) => {
    expect(parseReconcileResponse({ ...full, nextOffset: value })).toMatchObject({
      ok: false,
      code: 'bad_response',
    });
  });

  test('200 con revisión incompleta (HITO 79) marca truncated', () => {
    expect(parseReconcileResponse({ ...full, truncated: true })).toMatchObject({
      ok: true,
      data: { truncated: true },
    });
  });

  test.each([
    ['string', 'true'],
    ['número', 1],
    ['null', null],
  ])('truncated %s → bad_response', (_label, value) => {
    expect(parseReconcileResponse({ ...full, truncated: value })).toMatchObject({
      ok: false,
      code: 'bad_response',
    });
  });

  test('ignora campos extra', () => {
    expect(parseReconcileResponse({ ...full, extra: 'x' })).toMatchObject({
      ok: true,
      data: { found: 5, applied: 2 },
    });
  });

  test.each(['found', 'applied', 'failed', 'foreign', 'skipped'])(
    'falta %s → bad_response (no cero silencioso)',
    (field) => {
      const body = { ...full } as Record<string, unknown>;
      delete body[field];
      expect(parseReconcileResponse(body)).toMatchObject({ ok: false, code: 'bad_response' });
    },
  );

  test.each([
    ['negativo', -1],
    ['decimal', 1.5],
    ['string', '3'],
    ['null', null],
  ])('conteo %s → bad_response', (_label, value) => {
    expect(parseReconcileResponse({ ...full, applied: value })).toMatchObject({
      ok: false,
      code: 'bad_response',
    });
  });

  test('sin cuerpo → bad_response', () => {
    expect(parseReconcileResponse(null)).toMatchObject({ ok: false, code: 'bad_response' });
    expect(parseReconcileResponse(undefined)).toMatchObject({ ok: false, code: 'bad_response' });
  });
});

describe('reconcileSummaryText', () => {
  const base: ReconcileResult = {
    found: 0,
    applied: 0,
    failed: 0,
    foreign: 0,
    skipped: 0,
    truncated: false,
    nextOffset: null,
  };

  test('sin pagos en Mercado Pago', () => {
    expect(reconcileSummaryText(base)).toBe('Sin pagos nuevos en Mercado Pago.');
  });

  test('un pago revisado y aplicado (singular)', () => {
    expect(reconcileSummaryText({ ...base, found: 1, applied: 1 })).toBe(
      '1 pago revisado · 1 nuevo',
    );
  });

  test('varios pagos aplicados (plural)', () => {
    expect(reconcileSummaryText({ ...base, found: 3, applied: 3 })).toBe(
      '3 pagos revisados · 3 nuevos',
    );
  });

  test('muestra errores, ilegibles y ajenos si existen', () => {
    const text = reconcileSummaryText({
      ...base,
      found: 4,
      applied: 1,
      failed: 1,
      foreign: 1,
      skipped: 1,
    });
    expect(text).toContain('4 pagos revisados');
    expect(text).toContain('1 nuevo');
    expect(text).toContain('1 con error');
    expect(text).toContain('1 ilegible');
    expect(text).toContain('1 ajeno');
  });

  test('revisados pero ninguno nuevo no finge éxito total', () => {
    expect(reconcileSummaryText({ ...base, found: 2, applied: 0 })).toBe(
      '2 pagos revisados · 0 nuevos',
    );
  });

  test('revisión incompleta avisa que quedaron pagos sin revisar', () => {
    const text = reconcileSummaryText({ ...base, found: 100, applied: 100, truncated: true });
    expect(text).toContain('100 pagos revisados');
    expect(text).toContain('quedaron pagos sin revisar');
    // HITO 83: el cursor persistente hace que la próxima corrida continúe.
    expect(text).toContain('sigue donde quedó');
  });

  test('sin pagos pero incompleta tampoco se declara completa', () => {
    expect(reconcileSummaryText({ ...base, truncated: true })).toBe(
      'Sin pagos nuevos en Mercado Pago. · quedaron pagos sin revisar: volvé a conciliar y sigue donde quedó',
    );
  });
});
