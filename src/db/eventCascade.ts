// Cascada local del borrado de un evento (HITO 87).
//
// El servidor aplica la misma cascada en 0028 (trigger AFTER UPDATE sobre
// `events`), así que el estado local y el remoto coinciden aunque el borrado
// nazca en un dispositivo con datos parciales: el push del tombstone del evento
// dispara la cascada del servidor.
//
// Se mantiene puro para probarlo sin WatermelonDB: la única decisión es qué
// hacer con cada hijo según su estado de sincronización.

export type CascadeChildTable = 'guests' | 'providers' | 'budget_items' | 'timeline_nodes';

/** Tablas hijas del evento. `audit_logs` y `payments` quedan fuera a propósito:
 *  son pull-only y el servidor ya no genera filas para un evento borrado. */
export const CASCADE_TABLES: readonly CascadeChildTable[] = [
  'guests',
  'providers',
  'budget_items',
  'timeline_nodes',
];

export type CascadeAction = 'destroy' | 'tombstone' | 'skip';

/**
 * `_status` de WatermelonDB -> acción.
 * - `created`: nunca se sincronizó; no hay nada que empujar, se destruye.
 * - `deleted`: ya es tombstone; no se toca (idempotente).
 * - `updated`/`synced`: se marca como tombstone para propagar el soft delete.
 */
export function cascadeActionFor(status: string): CascadeAction {
  if (status === 'deleted') return 'skip';
  if (status === 'created') return 'destroy';
  return 'tombstone';
}
