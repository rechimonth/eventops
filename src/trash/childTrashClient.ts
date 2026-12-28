// HITO 90: transporte de la papelera de hijos.
//
// Dos llamadas directas a PostgREST, sin backend propio:
//   * `select id, <label>, updated_at from <tabla> where event_id = … and
//     is_deleted = true` — el RLS de 0003/0010 decide qué eventos ve el usuario.
//   * `rpc restore_child(uuid, text, uuid)` — INVOKER: la política de UPDATE de
//     la tabla decide; quien no puede editar el registro recibe 0 filas.
//
// Igual que el resto del sync, el fallo se clasifica (`syncErrors`) para no
// confundir "sin conexión" con "sin permiso" ni con "falta la migración 0030".

import { isUuid, parseRestoreCount, TRASH_ERROR_TEXT } from './trash';
import {
  CHILD_TRASH_ERROR_TEXT,
  CHILD_TRASH_LIMIT,
  childRestoreOutcome,
  childTrashErrorOf,
  isRestorableChildTable,
  parseChildTrashRows,
  type ChildRestoreOutcome,
  type ChildTrashErrorCode,
  type DeletedChild,
  type RestorableChildTable,
} from './childTrash';

/** Lo mínimo que necesita el módulo: inyectable para probarlo sin Supabase. */
export interface ChildTrashStore {
  list(
    table: RestorableChildTable,
    eventId: string,
    limit: number,
  ): Promise<{ data: unknown; error: unknown }>;
  restore(
    eventId: string,
    table: RestorableChildTable,
    id: string,
  ): Promise<{ data: unknown; error: unknown }>;
}

export type ChildTrashListResult =
  | { ok: true; items: DeletedChild[] }
  | { ok: false; code: ChildTrashErrorCode; message: string };

function normalizedUuid(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export async function listDeletedChildren(
  store: ChildTrashStore,
  eventId: string,
  table: RestorableChildTable,
): Promise<ChildTrashListResult> {
  if (!isRestorableChildTable(table)) {
    return { ok: false, code: 'invalid_table', message: CHILD_TRASH_ERROR_TEXT.invalid_table };
  }
  const event = normalizedUuid(eventId);
  if (!isUuid(event)) {
    return { ok: false, code: 'invalid_id', message: CHILD_TRASH_ERROR_TEXT.invalid_id };
  }

  let response: { data: unknown; error: unknown };
  try {
    response = await store.list(table, event, CHILD_TRASH_LIMIT);
  } catch (error) {
    return { ok: false, ...childTrashErrorOf(error) };
  }
  if (response.error) return { ok: false, ...childTrashErrorOf(response.error) };

  const parsed = parseChildTrashRows(table, response.data);
  if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message };
  return { ok: true, items: parsed.items };
}

export type ChildRestoreResult =
  | ChildRestoreOutcome
  | { ok: false; code: ChildTrashErrorCode; message: string };

export async function restoreDeletedChild(
  store: ChildTrashStore,
  eventId: string,
  table: RestorableChildTable,
  id: string,
): Promise<ChildRestoreResult> {
  if (!isRestorableChildTable(table)) {
    return { ok: false, code: 'invalid_table', message: CHILD_TRASH_ERROR_TEXT.invalid_table };
  }
  const event = normalizedUuid(eventId);
  const childId = normalizedUuid(id);
  if (!isUuid(event) || !isUuid(childId)) {
    return { ok: false, code: 'invalid_id', message: CHILD_TRASH_ERROR_TEXT.invalid_id };
  }

  let response: { data: unknown; error: unknown };
  try {
    response = await store.restore(event, table, childId);
  } catch (error) {
    return { ok: false, ...childTrashErrorOf(error) };
  }
  if (response.error) return { ok: false, ...childTrashErrorOf(response.error) };

  const counted = parseRestoreCount(response.data);
  if (!counted.ok) {
    return { ok: false, code: counted.code as ChildTrashErrorCode, message: TRASH_ERROR_TEXT.bad_response };
  }
  return childRestoreOutcome(table, counted.restored);
}
