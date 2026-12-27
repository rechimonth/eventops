import {
  MANUAL_REFRESH_OK,
  MANUAL_REFRESH_RUNNING,
  REFRESH_FAILURE_TEXT,
  manualRefreshText,
  reconcileRefreshText,
  refreshOutcomeOf,
  shouldRefreshAfterReconcile,
  type RefreshOutcome,
} from '../src/payments/refresh';
import type { ReconcileResult } from '../src/payments/reconcile';
import type { SyncFailureStatus } from '../src/sync/syncErrors';

// HITO 80: conciliar y no ver nada era el problema. Acá se fija cuándo se
// refresca el espejo local y qué se le dice al organizador, sin afirmar nunca
// "está en el panel" cuando el pull falló.

const result = (over: Partial<ReconcileResult> = {}): ReconcileResult => ({
  found: 0,
  applied: 0,
  failed: 0,
  foreign: 0,
  skipped: 0,
  truncated: false,
  nextOffset: null,
  ...over,
});

describe('shouldRefreshAfterReconcile (HITO 80)', () => {
  test('refresca cuando el servidor registró cobros nuevos', () => {
    expect(shouldRefreshAfterReconcile(result({ found: 2, applied: 2 }))).toBe(true);
    expect(shouldRefreshAfterReconcile(result({ found: 1, applied: 1 }))).toBe(true);
  });

  test('no refresca si no se registró nada (nada nuevo que traer)', () => {
    expect(shouldRefreshAfterReconcile(result())).toBe(false);
  });

  test('no refresca cuando revisó pagos pero todos fallaron o eran ajenos', () => {
    expect(shouldRefreshAfterReconcile(result({ found: 3, applied: 0, failed: 3 }))).toBe(false);
    expect(shouldRefreshAfterReconcile(result({ found: 1, applied: 0, foreign: 1 }))).toBe(false);
    expect(shouldRefreshAfterReconcile(result({ found: 2, applied: 0, skipped: 2 }))).toBe(false);
  });
});

describe('refreshOutcomeOf (HITO 80)', () => {
  test('un pull correcto se reporta como refresco logrado', () => {
    expect(refreshOutcomeOf({ status: 'ok' })).toEqual({ ok: true });
  });

  test('un pull fallido conserva el estado clasificado y el mensaje real', () => {
    const outcome = refreshOutcomeOf({
      status: 'offline',
      failure: { kind: 'offline', message: 'Network request failed', retriable: true },
    });
    expect(outcome).toEqual({ ok: false, status: 'offline', message: 'Network request failed' });
  });

  test('sin mensaje de fallo queda en null (no se inventa texto)', () => {
    expect(refreshOutcomeOf({ status: 'forbidden' })).toEqual({
      ok: false,
      status: 'forbidden',
      message: null,
    });
  });
});

describe('REFRESH_FAILURE_TEXT (HITO 80)', () => {
  test('cubre todos los estados de fallo posibles', () => {
    const statuses: SyncFailureStatus[] = ['offline', 'auth', 'forbidden', 'schema', 'error'];
    for (const status of statuses) {
      expect(typeof REFRESH_FAILURE_TEXT[status]).toBe('string');
      expect(REFRESH_FAILURE_TEXT[status].length).toBeGreaterThan(0);
    }
    expect(Object.keys(REFRESH_FAILURE_TEXT).sort()).toEqual([...statuses].sort());
  });
});

describe('reconcileRefreshText (HITO 80)', () => {
  test('sin cobros nuevos no agrega línea (el resumen ya lo dice)', () => {
    expect(reconcileRefreshText(result({ found: 4, applied: 0 }), null)).toBeNull();
    expect(reconcileRefreshText(result({ found: 4, applied: 0 }), { ok: true })).toBeNull();
  });

  test('mientras el pull corre avisa que está actualizando, sin afirmar el resultado', () => {
    const text = reconcileRefreshText(result({ found: 1, applied: 1 }), null);
    expect(text).toBe('1 cobro nuevo registrado, actualizando el panel…');
    expect(text).not.toContain('en el panel.');
  });

  test('con el pull ok afirma que el cobro ya está en el panel', () => {
    expect(reconcileRefreshText(result({ found: 3, applied: 3 }), { ok: true })).toBe(
      '3 cobros nuevos en el panel.',
    );
  });

  test('con el pull fallido dice el motivo y cuándo llegará', () => {
    const outcome: RefreshOutcome = { ok: false, status: 'offline', message: 'x' };
    const text = reconcileRefreshText(result({ found: 2, applied: 2 }), outcome);
    expect(text).toBe(
      '2 cobros nuevos en el servidor · no se pudo refrescar el panel (sin conexión); se actualizará en la próxima sincronización.',
    );
    expect(text).not.toContain('en el panel.');
  });

  test('un fallo de permisos no se disfraza de problema de red', () => {
    const text = reconcileRefreshText(result({ found: 1, applied: 1 }), {
      ok: false,
      status: 'forbidden',
      message: 'row-level security',
    });
    expect(text).toContain('el servidor negó el acceso');
    expect(text).not.toContain('sin conexión');
  });
});

// HITO 82: "Actualizar cobros" manual. Acá se fija qué se le dice al
// organizador antes, durante y después del pull dirigido, sin afirmar nunca
// "actualizado" cuando el pull falló.

describe('manualRefreshText (HITO 82)', () => {
  test('antes de pedir nada no hay línea de estado', () => {
    expect(manualRefreshText(false, null)).toBeNull();
  });

  test('durante el pull se dice que está actualizando', () => {
    expect(manualRefreshText(true, null)).toBe(MANUAL_REFRESH_RUNNING);
    // Un resultado viejo no puede tapar el "actualizando" de la corrida nueva.
    expect(manualRefreshText(true, { ok: true })).toBe(MANUAL_REFRESH_RUNNING);
    expect(manualRefreshText(true, { ok: false, status: 'offline', message: null })).toBe(
      MANUAL_REFRESH_RUNNING,
    );
  });

  test('pull exitoso: se afirma que los cobros quedaron al día', () => {
    expect(manualRefreshText(false, { ok: true })).toBe(MANUAL_REFRESH_OK);
  });

  test('pull fallido: se dice la causa y que el próximo ciclo los traerá', () => {
    for (const status of ['offline', 'auth', 'forbidden', 'schema', 'error'] as const) {
      const text = manualRefreshText(false, { ok: false, status, message: null });
      expect(text).toContain(REFRESH_FAILURE_TEXT[status]);
      expect(text).toContain('No se pudo actualizar');
      expect(text).toContain('próximo ciclo');
    }
  });

  test('nunca dice "actualizados" cuando falló', () => {
    const text = manualRefreshText(false, { ok: false, status: 'offline', message: null });
    expect(text).not.toBe(MANUAL_REFRESH_OK);
  });
});
