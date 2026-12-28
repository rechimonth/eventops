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

/** Mismo tope que el resto de los paneles: una página, sin paginar. */
export const TRASH_LIMIT = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/** Un id de evento es un uuid; el resto de los valores no llega al servidor. */
export function isEventId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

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

/**
 * Filas de `events` con `is_deleted = true` -> entradas de papelera.
 * Estricto a propósito: una fila sin id válido o sin reloj de borrado no se
 * inventa ni se descarta en silencio; la lista entera se reporta inválida.
 */
export function parseTrashRows(raw: unknown): TrashParseResult {
  if (!Array.isArray(raw)) {
    return { ok: false, code: 'bad_response', message: TRASH_ERROR_TEXT.bad_response };
  }
  const events: TrashEvent[] = [];
  for (const row of raw) {
    const id = field(row, 'id');
    // `updated_at` lo fija el servidor (0006) en el UPDATE del borrado; el
    // `last_write_at` del tombstone es el respaldo si el backend no lo manda.
    const deletedAt = toMs(field(row, 'updated_at')) ?? toMs(field(row, 'last_write_at'));
    if (typeof id !== 'string' || !UUID_RE.test(id) || deletedAt === null) {
      return { ok: false, code: 'bad_response', message: TRASH_ERROR_TEXT.bad_response };
    }
    const rawName = field(row, 'name');
    const name =
      typeof rawName === 'string' && rawName.trim() ? rawName.trim() : 'Evento sin nombre';
    events.push({ id, name, eventDate: toMs(field(row, 'event_date')), deletedAt });
  }
  return { ok: true, events };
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
