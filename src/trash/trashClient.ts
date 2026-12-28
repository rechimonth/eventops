// HITO 88: transporte de la papelera.
//
// Dos llamadas directas a PostgREST, sin backend propio:
//   * `select ... from events where is_deleted` — la política de 0003 ya limita
//     la lectura a lo del dueño (y a lo que `event_members` comparte).
//   * `rpc restore_event(uuid)` — invoker, así que el RLS de UPDATE decide:
//     un colaborador recibe 0 filas, no un error de permiso.
//
// El resultado se clasifica igual que el resto del sync (`syncErrors`) para que
// "sin conexión" no se confunda con "sin permiso" ni con "falta la migración".

import {
  isEventId,
  parseRestoreCount,
  parseTrashPage,
  restoreOutcome,
  trashCursorFilter,
  trashErrorOf,
  TRASH_ERROR_TEXT,
  TRASH_LIMIT,
  type RestoreOutcome,
  type TrashCursor,
  type TrashErrorCode,
  type TrashEvent,
} from './trash';

/** Lo mínimo que necesita el módulo: inyectable para probarlo sin Supabase. */
export interface TrashStore {
  list(limit: number, cursor: TrashCursor | null): Promise<{ data: unknown; error: unknown }>;
  restore(id: string): Promise<{ data: unknown; error: unknown }>;
}

export type TrashListResult =
  | { ok: true; events: TrashEvent[]; nextCursor: TrashCursor | null }
  | { ok: false; code: TrashErrorCode; message: string };

export async function listDeletedEvents(
  store: TrashStore,
  cursor: TrashCursor | null = null,
): Promise<TrashListResult> {
  if (cursor !== null && trashCursorFilter(cursor) === null) {
    return { ok: false, code: 'bad_response', message: TRASH_ERROR_TEXT.bad_response };
  }

  let response: { data: unknown; error: unknown };
  try {
    response = await store.list(TRASH_LIMIT, cursor);
  } catch (error) {
    return { ok: false, ...trashErrorOf(error) };
  }
  if (response.error) return { ok: false, ...trashErrorOf(response.error) };
  const parsed = parseTrashPage(response.data, TRASH_LIMIT);
  if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message };
  return { ok: true, events: parsed.events, nextCursor: parsed.nextCursor };
}

export type TrashRestoreResult = RestoreOutcome | { ok: false; code: TrashErrorCode; message: string };

export async function restoreDeletedEvent(
  store: TrashStore,
  eventId: string,
): Promise<TrashRestoreResult> {
  const id = typeof eventId === 'string' ? eventId.trim() : '';
  if (!isEventId(id)) {
    return { ok: false, code: 'invalid_id', message: TRASH_ERROR_TEXT.invalid_id };
  }

  let response: { data: unknown; error: unknown };
  try {
    response = await store.restore(id);
  } catch (error) {
    return { ok: false, ...trashErrorOf(error) };
  }
  if (response.error) return { ok: false, ...trashErrorOf(response.error) };

  const counted = parseRestoreCount(response.data);
  if (!counted.ok) return { ok: false, code: counted.code, message: counted.message };
  return restoreOutcome(counted.restored);
}
