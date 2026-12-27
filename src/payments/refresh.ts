// HITO 80: conciliar no alcanza si el organizador no ve el cobro.
//
// `POST /payments/reconcile` escribe los pagos en el servidor, pero el panel
// COBROS lee el espejo local (`payments` es pull-only): hasta este hito el
// organizador conciliaba, veía "3 nuevos" y la lista seguía igual durante los
// próximos minutos (pull periódico de 5 min / al volver a primer plano).
//
// Acá vive la interpretación (puro, sin React ni red): si hay que refrescar y
// qué decir. El pull real lo hace `syncEngine.refreshSync()`, que arranca una
// corrida NUEVA después de la que esté en vuelo, así el resultado que se
// devuelve sí incluye los cobros que el servidor acaba de escribir.
//
// Límite honesto: sólo se puede afirmar "está en el panel" cuando el pull
// terminó bien. Si falla (sin red, JWT vencido, RLS), se dice tal cual y se
// aclara que el próximo ciclo lo traerá; nunca se muestra un panel "actualizado"
// sin evidencia.

import type { SyncFailure, SyncFailureStatus } from '../sync/syncErrors';
import type { ReconcileResult } from './reconcile';

export type RefreshOutcome =
  | { ok: true }
  | { ok: false; status: SyncFailureStatus; message: string | null };

/** Estado mínimo que devuelve un ciclo de sincronización (`refreshSync`). */
export interface SyncLikeOutcome {
  status: 'ok' | SyncFailureStatus;
  failure?: SyncFailure;
}

/** Sin cobros nuevos no hay nada que el pull pueda traer de más. */
export function shouldRefreshAfterReconcile(result: ReconcileResult): boolean {
  return result.applied > 0;
}

export function refreshOutcomeOf(outcome: SyncLikeOutcome): RefreshOutcome {
  if (outcome.status === 'ok') return { ok: true };
  return { ok: false, status: outcome.status, message: outcome.failure?.message ?? null };
}

/** Motivo legible del fallo del pull (el `status` ya viene clasificado). */
export const REFRESH_FAILURE_TEXT: Record<SyncFailureStatus, string> = {
  offline: 'sin conexión',
  auth: 'la sesión venció',
  forbidden: 'el servidor negó el acceso',
  schema: 'falta aplicar una migración en el servidor',
  error: 'la sincronización falló',
};

function cobros(count: number): string {
  return `${count} cobro${count === 1 ? '' : 's'} nuevo${count === 1 ? '' : 's'}`;
}

// HITO 82: refresco manual del panel COBROS.
//
// `payments` es pull-only: sin este botón, el organizador depende del pull
// periódico (5 min) o de conciliar para ver un cobro recién generado. El botón
// sólo pide un pull dirigido (una tabla, sin push, sin mover el cursor), así que
// repetirlo es inocuo; se dice el resultado real, nunca "actualizado" a ciegas.

export const MANUAL_REFRESH_RUNNING = 'Actualizando cobros…';
export const MANUAL_REFRESH_OK = 'Cobros actualizados.';

/**
 * Línea de estado del botón "Actualizar cobros".
 * `null` = todavía no se pidió nada (no hay nada que decir).
 */
export function manualRefreshText(running: boolean, outcome: RefreshOutcome | null): string | null {
  if (running) return MANUAL_REFRESH_RUNNING;
  if (outcome === null) return null;
  if (outcome.ok) return MANUAL_REFRESH_OK;
  return `No se pudo actualizar (${REFRESH_FAILURE_TEXT[outcome.status]}); el próximo ciclo los traerá.`;
}

/**
 * Línea que acompaña al resumen de conciliación. `null` = no hubo nada que
 * refrescar (la conciliación no registró cobros nuevos).
 */
export function reconcileRefreshText(
  result: ReconcileResult,
  outcome: RefreshOutcome | null,
): string | null {
  if (!shouldRefreshAfterReconcile(result)) return null;
  const nuevos = cobros(result.applied);
  if (outcome === null) return `${nuevos} registrado${result.applied === 1 ? '' : 's'}, actualizando el panel…`;
  if (outcome.ok) return `${nuevos} en el panel.`;
  return `${nuevos} en el servidor · no se pudo refrescar el panel (${REFRESH_FAILURE_TEXT[outcome.status]}); se actualizará en la próxima sincronización.`;
}
