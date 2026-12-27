// HITO 81: pull dirigido por tabla.
//
// El HITO 80 refrescó el panel de cobros con `refreshSync()`, que corre un ciclo
// COMPLETO: las siete tablas, paginadas, más el push. Para ver un cobro recién
// conciliado eso es de más (y si el push falla, el refresco se reporta como
// fallido aunque el pull haya traído el cobro).
//
// Un pull dirigido NO puede usar el mismo cierre que un ciclo completo:
//
// 1. **El cursor global no avanza.** WatermelonDB guarda un único
//    `lastPulledAt`. Si un pull que sólo leyó `payments` lo moviera a "ahora",
//    las otras seis tablas quedarían con un hueco permanente entre el cursor
//    viejo y el nuevo: sus cambios nunca se pedirían. Por eso el pull dirigido
//    devuelve el cursor anterior como timestamp (releer `payments` desde la
//    ventana de solape es idempotente).
// 2. **No se empuja.** WatermelonDB marca TODO cambio local como sincronizado
//    apenas `pushChanges` devuelve, sin importar qué subió. Un `pushChanges`
//    vacío descartaría en silencio el trabajo pendiente, así que en modo
//    dirigido la fase de push se omite (no se pasa la callback) y lo pendiente
//    sigue pendiente hasta el próximo ciclo completo.
// 3. **Sin cursor no hay ventana.** En el primer sync (`lastPulledAt` nulo o 0)
//    no hay de dónde leer "lo nuevo": el pull dirigido se descarta y corre el
//    ciclo completo.

import { SYNC_TABLES, type SyncTable } from './mapping';

/** `null` = ciclo completo (todas las tablas). */
export type PullScope = readonly SyncTable[] | null;

/** Lo único que el panel COBROS necesita tras conciliar. */
export const PAYMENTS_SCOPE: readonly SyncTable[] = ['payments'];

/**
 * Tablas que el ciclo va a traer. Se filtran las desconocidas, se quitan
 * repetidas y se conserva el orden de `SYNC_TABLES` (el pull lo usa para
 * ordenar los requests, así dos corridas con el mismo scope consultan igual).
 */
export function tablesForScope(scope: PullScope): readonly SyncTable[] {
  if (scope === null) return SYNC_TABLES;
  const wanted = new Set(scope);
  return SYNC_TABLES.filter((table) => wanted.has(table));
}

/** Un pull dirigido necesita un cursor previo: sin él no hay ventana "desde". */
export function canScopePull(scope: PullScope, lastPulledAt: number | null | undefined): boolean {
  if (scope === null) return true;
  return typeof lastPulledAt === 'number' && Number.isFinite(lastPulledAt) && lastPulledAt > 0;
}

export interface CursorInput {
  scope: PullScope;
  lastPulledAt: number | null;
  /** `updated_at` máximo realmente visto en el ciclo. */
  watermark: number;
  /** Inicio del pull: acota el cursor cuando no llegó ninguna fila. */
  startedAtMs: number;
}

/**
 * Cursor a guardar al terminar el pull.
 *
 * - Dirigido: el cursor anterior, sin avanzar (ver el punto 1 de arriba).
 * - Completo: el mayor `updated_at` visto, nunca por debajo del cursor previo.
 * - Completo sin filas (cuenta nueva o nada cambió): `startedAtMs`, porque
 *   WatermelonDB rechaza un timestamp 0 (`pullChanges() returned invalid
 *   timestamp`) y el sync quedaría fallando para siempre en una cuenta vacía.
 */
export function cursorAfterPull(input: CursorInput): number {
  const previous =
    typeof input.lastPulledAt === 'number' && Number.isFinite(input.lastPulledAt) && input.lastPulledAt > 0
      ? Math.floor(input.lastPulledAt)
      : 0;

  if (input.scope !== null) return previous > 0 ? previous : 1;

  const watermark =
    typeof input.watermark === 'number' && Number.isFinite(input.watermark) && input.watermark > 0
      ? Math.floor(input.watermark)
      : 0;
  if (watermark > 0) return Math.max(previous, watermark);

  const started =
    typeof input.startedAtMs === 'number' && Number.isFinite(input.startedAtMs) && input.startedAtMs > 0
      ? Math.floor(input.startedAtMs)
      : 0;
  return started > 0 ? started : Math.max(previous, 1);
}

/**
 * ¿El ciclo declara fase de push? Sólo el completo.
 *
 * No alcanza con un `pushChanges` vacío: WatermelonDB marca todo cambio local
 * como sincronizado apenas la callback devuelve, así que en un pull dirigido la
 * fase se omite y lo pendiente sigue pendiente hasta el próximo ciclo completo.
 */
export function shouldPushInScope(scope: PullScope): boolean {
  return scope === null;
}
