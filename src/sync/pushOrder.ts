// HITO 42: orden determinista del push (padre antes que hijo).
//
// WatermelonDB entrega `changes` como un objeto por tabla en el orden de las
// colecciones registradas. Ese orden no es un contrato: si `guests` se empuja
// antes que `events`, PostgREST responde 23503 (FK) y `synchronize()` aborta
// completo. El siguiente ciclo repite el mismo orden y el sync queda en
// livelock: el alta offline de un evento con hijos nunca sube.
//
// Acá se declara el grafo de dependencias FK del esquema y se ordena el push
// por profundidad topológica. Es puro (sin Watermelon ni Supabase) para
// testearlo en CI y para que el orden no dependa de cómo se declaren las
// colecciones.

import { isPullOnlyTable, pushableChanges } from './tableScope';
import { SYNC_TABLES, type SyncTable } from './mapping';

/**
 * Dependencias FK de cada tabla: la tabla no puede insertarse antes que las
 * listadas acá. `events` es la raíz (`owner_id = auth.uid()`).
 */
export const TABLE_DEPENDENCIES: Record<SyncTable, readonly SyncTable[]> = {
  events: [],
  providers: ['events'],
  guests: ['events'],
  budget_items: ['events'],
  // `timeline_nodes` referencia al evento y, opcionalmente, a un proveedor.
  timeline_nodes: ['events', 'providers'],
  // Pull-only: nunca se empuja (ver tableScope). Sin dependencias.
  audit_logs: [],
};

/**
 * Profundidad topológica (camino más largo desde una raíz). Un rango menor se
 * empuja antes. Un ciclo de dependencias es un error de programación: se lanza
 * en vez de producir un orden arbitrario que rompería el push.
 */
export function computePushRanks(
  deps: Record<string, readonly string[]>,
): Record<string, number> {
  const ranks: Record<string, number> = {};
  const visiting = new Set<string>();

  const rankOf = (table: string): number => {
    if (ranks[table] !== undefined) return ranks[table];
    if (visiting.has(table)) {
      throw new Error(`[pushOrder] ciclo de dependencias en '${table}'`);
    }
    visiting.add(table);
    let rank = 0;
    for (const parent of deps[table] ?? []) {
      rank = Math.max(rank, rankOf(parent) + 1);
    }
    visiting.delete(table);
    ranks[table] = rank;
    return rank;
  };

  for (const table of Object.keys(deps)) rankOf(table);
  return ranks;
}

export const TABLE_PUSH_RANK: Record<SyncTable, number> = computePushRanks(
  TABLE_DEPENDENCIES,
) as Record<SyncTable, number>;

/** Rango de push de una tabla; una tabla desconocida va al final. */
export function pushRankOf(table: string): number {
  return TABLE_PUSH_RANK[table as SyncTable] ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Ordena entradas `[tabla, valor]` por rango de push, de forma estable: dos
 * tablas del mismo rango (p. ej. `guests` y `providers`) conservan el orden de
 * entrada, y las tablas desconocidas quedan al final.
 */
export function orderTablesForPush<T>(entries: Array<[SyncTable, T]>): Array<[SyncTable, T]> {
  return entries
    .map((entry, index) => ({ entry, index, rank: pushRankOf(entry[0]) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ entry }) => entry);
}

/**
 * Cambios locales que el push puede enviar, ya ordenados padre → hijo.
 * Descarta pull-only y tablas fuera de `SYNC_TABLES` (vía `pushableChanges`).
 */
export function orderedPushableChanges<T>(
  changes: Record<string, T>,
): Array<[SyncTable, T]> {
  return orderTablesForPush(pushableChanges(changes));
}

/**
 * Ordena la cola de reintentos por rango de tabla (estable: dentro de una misma
 * tabla se respeta el orden de llegada). Si un padre y un hijo quedaron
 * encolados juntos, el padre se reintenta primero y el hijo no gasta intentos
 * contra una FK que todavía no existe.
 */
export function orderRecordsForDrain<T extends { table: string }>(records: readonly T[]): T[] {
  return records
    .map((record, index) => ({ record, index, rank: pushRankOf(record.table) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ record }) => record);
}

/** Tablas sincronizadas que el push puede escribir (para contratos de test). */
export function writableSyncTables(): SyncTable[] {
  return (SYNC_TABLES as readonly SyncTable[]).filter(
    (table) => !isPullOnlyTable(table) && pushRankOf(table) !== Number.MAX_SAFE_INTEGER,
  );
}
