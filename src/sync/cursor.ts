// HITO 8: cursor del pull con ventana de solape.
//
// `updated_at = now()` (migración 0006) es monótono por reloj, pero NO por orden
// de commit: dos transacciones concurrentes pueden commitear fuera de orden y
// una fila con `updated_at` menor puede llegar después de que otro dispositivo
// ya avanzó el cursor. Sin protección esa fila se pierde en silencio.
//
// Solución práctica y verificable: al hacer pull se relee una ventana de solape
// anterior al cursor (`cursor - OVERLAP`). La aplicación local es idempotente
// (upsert por id), así que releer filas ya vistas no tiene efecto; y una fila
// que commiteó tarde, con `updated_at` dentro de la ventana, se recupera.
//
// Límite honesto: la ventana acota la carrera al tiempo entre el inicio de una
// transacción (que fija `now()`) y el pull que avanza el cursor. Con la ventana
// por defecto (5 min) y transacciones cortas el riesgo es despreciable; un cierre
// exacto requeriría un cursor de commit (xmin/snapshot), que un Supabase
// gestionado no expone de forma simple.

import { maxUpdatedAtMs, type RawRow } from './mapping';

export const DEFAULT_OVERLAP_MS = 5 * 60 * 1000;

/** Inicio de la ventana de pull: cursor menos el solape, nunca negativo. */
export function pullSinceMs(
  lastPulledAt: number | null | undefined,
  overlapMs: number = DEFAULT_OVERLAP_MS,
): number {
  const cursor = Number.isFinite(lastPulledAt) ? Number(lastPulledAt) : 0;
  if (cursor <= 0) return 0; // primer sync: se trae todo
  const overlap = Number.isFinite(overlapMs) && overlapMs > 0 ? overlapMs : 0;
  return Math.max(0, cursor - overlap);
}

/**
 * Próximo cursor: el mayor `updated_at` observado, sin retroceder por debajo del
 * cursor anterior. Un pull que solo devuelve la ventana de solape no hace
 * retroceder el cursor, y el cursor siempre avanza hasta el máximo visto.
 */
export function nextWatermark(
  previous: number | null | undefined,
  rows: RawRow[],
): number {
  const prev = Number.isFinite(previous) ? Number(previous) : 0;
  return Math.max(prev, maxUpdatedAtMs(rows));
}
