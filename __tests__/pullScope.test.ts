import { SYNC_TABLES } from '../src/sync/mapping';
import {
  PAYMENTS_SCOPE,
  canScopePull,
  cursorAfterPull,
  shouldPushInScope,
  tablesForScope,
} from '../src/sync/pullScope';

// HITO 81: decisiones del pull dirigido. Son las que evitan los dos daños
// silenciosos del refresco por tabla: un cursor global que salta tablas no
// leídas y un push vacío que marca como sincronizado lo que nunca se subió.

describe('tablesForScope', () => {
  it('sin alcance trae las siete tablas', () => {
    expect(tablesForScope(null)).toEqual(SYNC_TABLES);
    expect(tablesForScope(null)).toHaveLength(7);
  });

  it('con alcance trae sólo lo pedido', () => {
    expect(tablesForScope(PAYMENTS_SCOPE)).toEqual(['payments']);
  });

  it('filtra tablas desconocidas, quita repetidas y respeta el orden del esquema', () => {
    const scope = ['payments', 'guests', 'guests', 'no_existe', 'events'] as never[];
    expect(tablesForScope(scope)).toEqual(['events', 'guests', 'payments']);
  });

  it('un alcance vacío no trae nada (no se interpreta como completo)', () => {
    expect(tablesForScope([])).toEqual([]);
  });
});

describe('canScopePull', () => {
  it('el ciclo completo no necesita cursor', () => {
    expect(canScopePull(null, null)).toBe(true);
    expect(canScopePull(null, 0)).toBe(true);
  });

  it('el pull dirigido exige un cursor previo positivo', () => {
    expect(canScopePull(PAYMENTS_SCOPE, 1_700_000_000_000)).toBe(true);
    expect(canScopePull(PAYMENTS_SCOPE, null)).toBe(false);
    expect(canScopePull(PAYMENTS_SCOPE, undefined)).toBe(false);
    expect(canScopePull(PAYMENTS_SCOPE, 0)).toBe(false);
    expect(canScopePull(PAYMENTS_SCOPE, Number.NaN)).toBe(false);
    expect(canScopePull(PAYMENTS_SCOPE, Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe('cursorAfterPull', () => {
  const previous = 1_700_000_000_000;

  it('el pull dirigido devuelve el cursor anterior aunque haya visto filas nuevas', () => {
    const cursor = cursorAfterPull({
      scope: PAYMENTS_SCOPE,
      lastPulledAt: previous,
      watermark: previous + 60_000,
      startedAtMs: previous + 120_000,
    });
    expect(cursor).toBe(previous);
  });

  it('el pull dirigido nunca devuelve 0 (WatermelonDB lo rechaza)', () => {
    expect(
      cursorAfterPull({ scope: PAYMENTS_SCOPE, lastPulledAt: 0, watermark: 0, startedAtMs: 0 }),
    ).toBe(1);
  });

  it('el ciclo completo avanza al mayor updated_at visto', () => {
    expect(
      cursorAfterPull({
        scope: null,
        lastPulledAt: previous,
        watermark: previous + 60_000,
        startedAtMs: previous + 120_000,
      }),
    ).toBe(previous + 60_000);
  });

  it('el ciclo completo no retrocede el cursor si sólo releyó la ventana de solape', () => {
    expect(
      cursorAfterPull({
        scope: null,
        lastPulledAt: previous,
        watermark: previous - 30_000,
        startedAtMs: previous + 1000,
      }),
    ).toBe(previous);
  });

  it('un pull completo sin filas usa el inicio del pull, no 0', () => {
    // WatermelonDB: "pullChanges() returned invalid timestamp 0" y la cuenta
    // recién creada no podía terminar nunca su primer sync.
    expect(
      cursorAfterPull({ scope: null, lastPulledAt: null, watermark: 0, startedAtMs: 1_700_000_005_000 }),
    ).toBe(1_700_000_005_000);
  });

  it('sin reloj usable devuelve al menos 1', () => {
    expect(cursorAfterPull({ scope: null, lastPulledAt: null, watermark: 0, startedAtMs: 0 })).toBe(1);
  });
});

describe('shouldPushInScope', () => {
  it('el pull dirigido no declara fase de push', () => {
    expect(shouldPushInScope(PAYMENTS_SCOPE)).toBe(false);
  });

  it('el ciclo completo sí empuja el trabajo pendiente', () => {
    expect(shouldPushInScope(null)).toBe(true);
  });
});
