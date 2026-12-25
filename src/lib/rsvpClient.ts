// HITO 63: cliente público de RSVP (`GET /rsvp/:slug`, `POST /rsvp`).
//
// La capability es el slug: no viaja ningún JWT y el backend resuelve el acceso
// con `service_role` acotado a ese slug (ver functions/app.ts). Por eso este
// módulo NO pide sesión, a diferencia de `aiClient`.
//
// Nunca inventa datos: si no hay backend configurado devuelve `no_backend` en
// vez de una invitación de demo. Mostrar un nombre o una mesa inventados a un
// invitado real sería peor que un error.
//
// Módulo puro: `fetch` y el reloj de timeout se inyectan; se testea sin React.

export const SLUG_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const RSVP_STATUSES = ['pending', 'confirmed', 'declined'] as const;
export type RsvpStatus = (typeof RSVP_STATUSES)[number];
export type RsvpAnswer = 'confirmed' | 'declined';

export const MAX_DIETARY_LENGTH = 200;

export interface Invitation {
  guestName: string;
  eventName: string;
  /** ISO 8601 devuelto por el backend; se valida con Date.parse. */
  eventDate: string;
  venue: string | null;
  tableId: string | null;
  rsvpStatus: RsvpStatus;
}

export type RsvpErrorCode =
  | 'no_backend' // falta EXPO_PUBLIC_API_URL/EXPO_PUBLIC_AI_API
  | 'invalid_slug' // el enlace no trae una capability válida (fallo local)
  | 'not_found' // 404: el slug no existe o la invitación fue borrada
  | 'unavailable' // 503/5xx: el backend no pudo consultar o responder
  | 'rate_limited' // 429
  | 'client' // otro 4xx (400 del POST: slug/estado rechazado)
  | 'network' // `fetch` rechazó (sin conexión)
  | 'timeout' // AbortController
  | 'bad_response'; // 2xx sin JSON válido o con forma inesperada

export interface RsvpError {
  ok: false;
  code: RsvpErrorCode;
  message: string;
  status?: number;
}

export interface RsvpSuccess<T> {
  ok: true;
  data: T;
}

export type RsvpResult<T> = RsvpSuccess<T> | RsvpError;

// Forma mínima de `Response`: evita depender de los tipos DOM en React Native.
export interface RsvpResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export interface RsvpDeps {
  apiBase: string;
  fetch: (url: string, init: RequestInit) => Promise<RsvpResponse>;
  timeoutMs?: number;
}

export interface SubmitRsvpInput {
  slug: string;
  status: RsvpAnswer;
  dietary?: string;
}

const DEFAULT_TIMEOUT_MS = 8000;

function baseOf(deps: RsvpDeps): string {
  return (deps.apiBase ?? '').trim().replace(/\/+$/, '');
}

function httpError(status: number, code?: RsvpErrorCode): RsvpError {
  if (code) {
    return { ok: false, code, message: errorTextFor(code), status };
  }
  if (status === 404) return { ok: false, code: 'not_found', message: errorTextFor('not_found'), status };
  if (status === 429) return { ok: false, code: 'rate_limited', message: errorTextFor('rate_limited'), status };
  if (status >= 500) return { ok: false, code: 'unavailable', message: errorTextFor('unavailable'), status };
  return { ok: false, code: 'client', message: errorTextFor('client'), status };
}

// Mensajes accionables por código. Compartidos con el modelo de vista
// (`src/live/rsvpScreen.ts`) para que cliente y pantalla nunca se contradigan.
export const RSVP_ERROR_TEXT: Record<RsvpErrorCode, string> = {
  no_backend: 'La confirmación de asistencia no está configurada.',
  invalid_slug: 'El enlace de invitación no es válido.',
  not_found: 'No encontramos esta invitación.',
  unavailable: 'El servicio no está disponible; probá de nuevo en un rato.',
  rate_limited: 'Demasiados intentos; esperá un minuto y reintentá.',
  client: 'No pudimos procesar la solicitud.',
  network: 'Sin conexión; revisá tu red e intentá de nuevo.',
  timeout: 'La consulta tardó demasiado; intentá de nuevo.',
  bad_response: 'Respuesta inválida del servidor.',
};

const errorTextFor = (code: RsvpErrorCode) => RSVP_ERROR_TEXT[code] ?? RSVP_ERROR_TEXT.client;

async function request(
  deps: RsvpDeps,
  url: string,
  init: RequestInit,
): Promise<{ status: number; data?: unknown; error?: RsvpError }> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS) : null;

  let response: RsvpResponse;
  try {
    response = await deps.fetch(url, { ...init, ...(ctrl ? { signal: ctrl.signal } : {}) });
  } catch (e) {
    const aborted = (e as { name?: string } | null)?.name === 'AbortError';
    const code: RsvpErrorCode = aborted ? 'timeout' : 'network';
    return { status: 0, error: { ok: false, code, message: errorTextFor(code) } };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response.ok) return { status: response.status, error: httpError(response.status) };

  try {
    return { status: response.status, data: await response.json() };
  } catch {
    return { status: response.status, error: { ok: false, code: 'bad_response', message: errorTextFor('bad_response'), status: response.status } };
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Lista blanca estricta: si el backend agrega columnas, no pasan al estado de la
 * pantalla. Un campo con tipo inesperado invalida la respuesta entera en vez de
 * mostrarse a medias.
 */
export function parseInvitation(raw: unknown): Invitation | null {
  const body = asRecord(raw);
  if (!body || body.ok !== true) return null;
  const row = asRecord(body.invitation);
  if (!row) return null;

  const { guestName, eventName, eventDate, venue, tableId, rsvpStatus } = row;
  if (typeof guestName !== 'string' || !guestName.trim()) return null;
  if (typeof eventName !== 'string' || !eventName.trim()) return null;
  if (typeof eventDate !== 'string' || !Number.isFinite(Date.parse(eventDate))) return null;
  if (venue !== null && typeof venue !== 'string') return null;
  if (tableId !== null && typeof tableId !== 'string') return null;
  if (!RSVP_STATUSES.includes(rsvpStatus as RsvpStatus)) return null;

  return {
    guestName,
    eventName,
    eventDate,
    venue: venue as string | null,
    tableId: tableId as string | null,
    rsvpStatus: rsvpStatus as RsvpStatus,
  };
}

/** Lee la invitación por capability. Un slug inválido no toca la red. */
export async function loadInvitation(deps: RsvpDeps, slug: string): Promise<RsvpResult<Invitation>> {
  if (!SLUG_RE.test(String(slug ?? ''))) {
    return { ok: false, code: 'invalid_slug', message: errorTextFor('invalid_slug') };
  }
  const base = baseOf(deps);
  if (!base) return { ok: false, code: 'no_backend', message: errorTextFor('no_backend') };

  const out = await request(deps, `${base}/rsvp/${encodeURIComponent(slug)}`, { method: 'GET' });
  if (out.error) return out.error;

  const invitation = parseInvitation(out.data);
  if (!invitation) {
    return { ok: false, code: 'bad_response', message: errorTextFor('bad_response'), status: out.status };
  }
  return { ok: true, data: invitation };
}

/**
 * Registra la respuesta del invitado. `dietary` se omite del cuerpo cuando está
 * vacío: el backend solo pisa la dieta guardada si el invitado escribió algo.
 */
export async function submitRsvp(
  deps: RsvpDeps,
  input: SubmitRsvpInput,
): Promise<RsvpResult<{ status: RsvpAnswer }>> {
  if (!SLUG_RE.test(String(input?.slug ?? ''))) {
    return { ok: false, code: 'invalid_slug', message: errorTextFor('invalid_slug') };
  }
  if (input.status !== 'confirmed' && input.status !== 'declined') {
    return { ok: false, code: 'client', message: errorTextFor('client') };
  }
  const base = baseOf(deps);
  if (!base) return { ok: false, code: 'no_backend', message: errorTextFor('no_backend') };

  const dietary = (input.dietary ?? '').trim().slice(0, MAX_DIETARY_LENGTH);
  const body: Record<string, unknown> = { slug: input.slug, status: input.status };
  if (dietary) body.dietary = dietary;

  const out = await request(deps, `${base}/rsvp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (out.error) return out.error;

  const row = asRecord(out.data);
  if (!row || row.ok !== true) {
    return { ok: false, code: 'bad_response', message: errorTextFor('bad_response'), status: out.status };
  }
  return { ok: true, data: { status: input.status } };
}
