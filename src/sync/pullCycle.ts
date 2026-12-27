// HITO 81: el armado del pull, fuera de `syncEngine`.
//
// Antes vivía dentro de `pullChanges` y sólo se podía ejercitar con la base y
// el cliente de Supabase reales. Acá recibe la fuente de páginas y el estado
// local por parámetro (mismo patrón que `pullPager`/`pullPlan`/`pushAll`), así
// que un test puede correrlo con WatermelonDB real y una fuente falsa para
// comprobar qué tablas consultó y qué cursor devolvió.

import { buildTablePull, type PullLocalState } from './pullPlan';
import { cappedMaxUpdatedAtMs, pullTablePaged, type PullPageSource } from './pullPager';
import { pullSinceMs } from './cursor';
import { cursorAfterPull, tablesForScope, type PullScope } from './pullScope';
import type { SyncTable, TableChanges } from './mapping';

/**
 * Clave con la que WatermelonDB guarda el cursor (`sync/impl/index.js`). Se lee
 * para decidir ANTES de `synchronize` si el pull dirigido es posible y si hay
 * fase de push: `pushChanges` se declara al inicio, y un `pushChanges` vacío
 * haría que WatermelonDB marque como sincronizado lo que nunca se subió.
 */
export const LAST_PULLED_AT_KEY = '__watermelon_last_pulled_at';

/** Lo mínimo del adaptador que hace falta para leer el cursor. */
export interface LocalCursorStore {
  getLocal(key: string): Promise<string | undefined>;
}

/** Cursor guardado en ms, o `null` si no hay sync previo (o no se puede leer). */
export async function readLastPulledAt(store: LocalCursorStore): Promise<number | null> {
  try {
    const raw = await store.getLocal(LAST_PULLED_AT_KEY);
    const ms = Number(raw);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
  } catch {
    return null;
  }
}

export interface PullCycleDeps {
  pageSource: PullPageSource;
  localStateFor(table: SyncTable): PullLocalState;
}

export interface PullCycleInput {
  lastPulledAt: number | null;
  /** `null` = ciclo completo. */
  scope?: PullScope;
  /** Inicio del pull (por defecto ahora): acota el cursor a lo ya leído. */
  startedAtMs?: number;
  overlapMs?: number;
}

export interface PullCycleResult {
  changes: Record<string, TableChanges>;
  /** Cursor a guardar. En un pull dirigido es el anterior: no avanza. */
  timestamp: number;
  tables: readonly SyncTable[];
  watermark: number;
}

export async function buildPullCycle(
  deps: PullCycleDeps,
  input: PullCycleInput,
): Promise<PullCycleResult> {
  const scope = input.scope ?? null;
  const tables = tablesForScope(scope);
  const startedAtMs =
    typeof input.startedAtMs === 'number' && Number.isFinite(input.startedAtMs)
      ? input.startedAtMs
      : Date.now();
  const lastPulledAt =
    typeof input.lastPulledAt === 'number' && Number.isFinite(input.lastPulledAt)
      ? input.lastPulledAt
      : null;

  // Ventana de solape (HITO 8): releer `cursor - OVERLAP` recupera filas que
  // commitearon tarde; la aplicación local es un upsert idempotente.
  const sinceMs = pullSinceMs(lastPulledAt, input.overlapMs);

  const changes: Record<string, TableChanges> = {};
  let watermark = lastPulledAt ?? 0;

  for (const table of tables) {
    const { rows } = await pullTablePaged(table, deps.pageSource, { sinceMs });
    // `fetchIds()` excluye los borrados locales; `buildTablePull` los recupera
    // aparte para que el pull no resucite una fila que el usuario borró.
    changes[table] = await buildTablePull(table, rows, deps.localStateFor(table));
    watermark = Math.max(watermark, cappedMaxUpdatedAtMs(rows, startedAtMs));
  }

  return {
    changes,
    timestamp: cursorAfterPull({ scope, lastPulledAt, watermark, startedAtMs }),
    tables,
    watermark,
  };
}
