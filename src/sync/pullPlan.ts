import { splitRemoteRows, type RawRow, type SyncTable, type TableChanges } from './mapping';

/**
 * Estado local que el pull necesita de WatermelonDB. Se inyecta para que la
 * planificación del pull sea testeable con el adaptador real (LokiJS/SQLite)
 * sin arrastrar `src/db/database.ts`.
 */
export interface PullLocalState {
  fetchLocalIds(): Promise<string[]>;
  fetchDeletedIds(): Promise<string[]>;
}

/**
 * Convierte las filas remotas de una tabla en `created/updated/deleted` para
 * `synchronize`. Pasa aparte los borrados locales pendientes (que `fetchIds()`
 * omite) para que el pull no resucite una fila que el usuario borró.
 */
export async function buildTablePull(
  table: SyncTable,
  rows: RawRow[],
  state: PullLocalState,
): Promise<TableChanges> {
  const localIds = new Set((await state.fetchLocalIds()).map(String));
  const locallyDeletedIds = new Set((await state.fetchDeletedIds()).map(String));
  return splitRemoteRows(table, rows, localIds, locallyDeletedIds);
}
