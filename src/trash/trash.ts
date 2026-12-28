// HITO 88: la papelera del organizador.
//
// El borrado de EventOps es lógico (tombstone + LWW), pero hasta ahora no había
// camino de vuelta: `softDeleteEvent` destruye también las copias locales
// (WatermelonDB empuja los tombstones como `deleted` y el pull los aplica igual),
// así que un evento borrado no existe en el dispositivo y la papelera tiene que
// leer del servidor. Este módulo es puro (sin React ni red) para poder verificar
// el parseo y los mensajes en CI; el transporte vive en `trashClient`.

import { classifySyncError } from '../sync/syncErrors';
import { formatLastSync } from '../sync/lastSync';

/** Filas por página de la papelera. */
export const TRASH_LIMIT = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Instante ISO con la precisión que manda Postgres (hasta microsegundos).
 * `Date` sólo guarda milisegundos: truncar el reloj del cursor haría que
 * `updated_at.eq.<cursor>` no coincida con la fila real y las que comparten
 * microsegundo superior (`.123456`) quedaran fuera de la siguiente página.
 * Por eso el cursor viaja como texto exacto, no como epoch ms.
 */
const CURSOR_TS_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;

export interface TrashEvent {
  id: string;
  name: string;
  /** Fecha del evento (epoch ms) o `null` si no estaba cargada. */
  eventDate: number | null;
  /** Cuándo se borró según el servidor (epoch ms). */
  deletedAt: number;
}

export type TrashErrorCode =
  | 'invalid_id'
  | 'unauthorized'
  | 'forbidden'
  | 'schema'
  | 'network'
  | 'server'
  | 'bad_response'
  | 'not_restorable';

export const TRASH_ERROR_TEXT: Record<TrashErrorCode, string> = {
  invalid_id: 'El evento no es válido.',
  unauthorized: 'Tu sesión venció; volvé a iniciar sesión.',
  forbidden: 'No sos el dueño del evento, así que no podés restaurarlo.',
  schema: 'El servidor no tiene aplicada la migración de restauración (0029).',
  network: 'Sin conexión: la papelera vive en el servidor, reintentá cuando vuelvas a estar online.',
  server: 'El servidor falló al leer o restaurar la papelera.',
  bad_response: 'Respuesta inválida del servidor.',
  not_restorable:
    'No se restauró nada: el evento no existe, no es tuyo, o ya estaba activo.',
};

/** Error de red/RLS -> código de la papelera, reusando la clasificación del sync. */
export function trashErrorOf(error: unknown): { code: TrashErrorCode; message: string } {
  const { kind } = classifySyncError(error);
  switch (kind) {
    case 'auth':
      return { code: 'unauthorized', message: TRASH_ERROR_TEXT.unauthorized };
    case 'forbidden':
      return { code: 'forbidden', message: TRASH_ERROR_TEXT.forbidden };
    case 'schema':
      return { code: 'schema', message: TRASH_ERROR_TEXT.schema };
    case 'offline':
      return { code: 'network', message: TRASH_ERROR_TEXT.network };
    default:
      return { code: 'server', message: TRASH_ERROR_TEXT.server };
  }
}

/** Un id de fila sincronizada es un uuid; nada más llega al servidor. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** @deprecated usar `isUuid`; se conserva por compatibilidad de imports. */
export const isEventId = isUuid;

function field(row: unknown, key: string): unknown {
  return row && typeof row === 'object' ? (row as Record<string, unknown>)[key] : undefined;
}

function toMs(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  }
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) || ms <= 0 ? null : ms;
}

export type TrashParseResult =
  | { ok: true; events: TrashEvent[] }
  | { ok: false; code: 'bad_response'; message: string };

/** Clave de la página siguiente (keyset): reloj exacto del tombstone + id. */
export interface TrashCursor {
  /** `updated_at` tal cual lo devolvió Postgres (texto, no epoch ms). */
  updatedAt: string;
  id: string;
}

function badResponse(): { ok: false; code: 'bad_response'; message: string } {
  return { ok: false, code: 'bad_response', message: TRASH_ERROR_TEXT.bad_response };
}

/** Normaliza el ISO del servidor (`+00`, `+00:00`, espacio) y valida inyección. */
export function normalizeCursorTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!CURSOR_TS_RE.test(trimmed)) return null;
  return trimmed.replace(' ', 'T').replace(/\+00(:?00)?$/, 'Z');
}

/**
 * Predicado PostgREST para "lo que va después de este cursor" con orden
 * `updated_at desc, id desc`. Devuelve `null` si el cursor no es confiable:
 * usarlo a ciegas repetiría la primera página o, peor, inyectaría filtros.
 *
 * Sirve para cualquier tabla con `id` uuid y `updated_at` (eventos e hijos).
 */
export function keysetCursorFilter(cursor: TrashCursor | null | undefined): string | null {
  if (!cursor) return null;
  const at = normalizeCursorTimestamp(cursor.updatedAt);
  if (!at || !isUuid(cursor.id)) return null;
  // `eq` + `lt` sobre el id resuelve los empates de reloj (una cascada escribe
  // varios tombstones con el mismo `now()`), que un cursor sólo por fecha
  // saltearía o repetiría.
  return `updated_at.lt.${at},and(updated_at.eq.${at},id.lt.${cursor.id})`;
}

/** Alias histórico del keyset de `events`; comparte implementación con hijos. */
export function trashCursorFilter(cursor: TrashCursor | null | undefined): string | null {
  return keysetCursorFilter(cursor);
}

interface ParsedTrashRow {
  event: TrashEvent;
  cursorAt: string | null;
}

type ParsedRows =
  | { ok: true; rows: ParsedTrashRow[] }
  | { ok: false; code: 'bad_response'; message: string };

function parseRows(raw: unknown): ParsedRows {
  if (!Array.isArray(raw)) return badResponse();
  const rows: ParsedTrashRow[] = [];
  for (const row of raw) {
    const id = field(row, 'id');
    // `updated_at` lo fija el servidor (0006) en el UPDATE del borrado; el
    // `last_write_at` del tombstone es el respaldo si el backend no lo manda.
    const deletedAt = toMs(field(row, 'updated_at')) ?? toMs(field(row, 'last_write_at'));
    if (typeof id !== 'string' || !UUID_RE.test(id) || deletedAt === null) {
      return badResponse();
    }
    const rawName = field(row, 'name');
    const name =
      typeof rawName === 'string' && rawName.trim() ? rawName.trim() : 'Evento sin nombre';
    rows.push({
      event: { id, name, eventDate: toMs(field(row, 'event_date')), deletedAt },
      cursorAt: normalizeCursorTimestamp(field(row, 'updated_at')),
    });
  }
  return { ok: true, rows };
}

/**
 * Filas de `events` con `is_deleted = true` -> entradas de papelera.
 * Estricto a propósito: una fila sin id válido o sin reloj de borrado no se
 * inventa ni se descarta en silencio; la lista entera se reporta inválida.
 */
export function parseTrashRows(raw: unknown): TrashParseResult {
  const parsed = parseRows(raw);
  if (!parsed.ok) return parsed;
  return { ok: true, events: parsed.rows.map((row) => row.event) };
}

export type TrashPageResult =
  | { ok: true; events: TrashEvent[]; nextCursor: TrashCursor | null }
  | { ok: false; code: 'bad_response'; message: string };

/**
 * Página de papelera + cursor de continuación. Hay página siguiente cuando la
 * página vino llena; el cursor es la última fila (orden `updated_at desc,
 * id desc`). Si esa fila no trae un `updated_at` paginable no se inventa un
 * cursor a medias: se reporta `bad_response`, porque detenerse ahí perdería
 * tombstones sin avisar.
 */
export function parseTrashPage(raw: unknown, limit: number = TRASH_LIMIT): TrashPageResult {
  const size =
    typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : TRASH_LIMIT;
  const parsed = parseRows(raw);
  if (!parsed.ok) return parsed;

  const events = parsed.rows.map((row) => row.event);
  if (events.length < size) return { ok: true, events, nextCursor: null };

  const last = parsed.rows[parsed.rows.length - 1];
  if (!last.cursorAt) return badResponse();
  return { ok: true, events, nextCursor: { updatedAt: last.cursorAt, id: last.event.id } };
}

/**
 * Une una página nueva a la lista ya cargada. El keyset es estable frente a
 * restauraciones (la fila restaurada sale del filtro sin desplazar offsets),
 * pero un tombstone cuyo reloj cambie entre páginas sí podría repetirse: se
 * deduplica por id conservando el orden de llegada.
 */
export function mergeTrashPages(existing: TrashEvent[], incoming: TrashEvent[]): TrashEvent[] {
  return mergeById(existing, incoming);
}

/**
 * Une páginas deduplicando por id y conservando el orden de llegada. El keyset
 * es estable frente a restauraciones, pero un tombstone cuyo reloj cambie entre
 * páginas sí podría repetirse.
 */
export function mergeById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const seen = new Set(existing.map((item) => item.id));
  const merged = [...existing];
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

export type RestoreCountResult =
  | { ok: true; restored: number }
  | { ok: false; code: 'bad_response'; message: string };

/**
 * `restore_event(uuid)` devuelve un entero (filas restauradas). PostgREST lo
 * entrega escalar; se acepta además un array de un elemento por si el backend
 * expone la función como `SETOF`. Cualquier otra forma es respuesta inválida:
 * asumir 0 sería decir "no se restauró" sin saberlo.
 */
export function parseRestoreCount(raw: unknown): RestoreCountResult {
  const value = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : null) : raw;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return { ok: true, restored: value };
  }
  return { ok: false, code: 'bad_response', message: TRASH_ERROR_TEXT.bad_response };
}

/** Texto de una fila de la papelera: nombre, fecha del evento y antigüedad. */
export function formatTrashLine(event: TrashEvent, nowMs: number): string {
  const when =
    event.eventDate === null ? 'sin fecha' : new Date(event.eventDate).toISOString().slice(0, 10);
  return `${event.name} · ${when} · borrado ${formatLastSync(event.deletedAt, nowMs)}`;
}

/** Resultado de restaurar: 1 fila es éxito; 0 es un "no se pudo" honesto. */
export type RestoreOutcome =
  | { ok: true; message: string }
  | { ok: false; code: 'not_restorable'; message: string };

export function restoreOutcome(restored: number): RestoreOutcome {
  if (restored > 0) {
    return {
      ok: true,
      message:
        restored === 1
          ? 'Evento restaurado. Sincronizando para recuperar sus datos…'
          : `${restored} eventos restaurados. Sincronizando…`,
    };
  }
  return { ok: false, code: 'not_restorable', message: TRASH_ERROR_TEXT.not_restorable };
}
