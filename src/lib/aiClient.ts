// HITO 32: cliente de los endpoints `/ai/*` del backend.
//
// El backend exige `Authorization: Bearer <jwt>` (`requireUser`), pero el hook
// anterior no mandaba el header: cada llamada devolvía 401 y el `catch` la
// convertía en respuestas mock. La app mostraba datos inventados como si los
// hubiera producido la IA.
//
// Módulo puro: `fetch`, el token y los temporizadores se inyectan, así que se
// testea sin React ni red.

export type AiPath = '/ai/boundary' | '/ai/scraper' | '/ai/rsvp-chase';

export type AiErrorCode =
  | 'no_backend' // no hay EXPO_PUBLIC_AI_API y los mocks no están habilitados
  | 'no_session' // no hay JWT: hay que iniciar sesión
  | 'unauthorized' // 401 incluso después de refrescar la sesión
  | 'forbidden' // 403: falta permiso (RLS / no es el dueño)
  | 'rate_limited' // 429
  | 'server' // 5xx
  | 'client' // otro 4xx
  | 'network' // `fetch` rechazó (sin conexión)
  | 'timeout' // AbortController
  | 'bad_response'; // 2xx sin JSON válido

export interface AiError {
  ok: false;
  code: AiErrorCode;
  message: string;
  status?: number;
}

export interface AiSuccess<T> {
  ok: true;
  data: T;
  source: 'server' | 'mock';
}

export type AiResult<T> = AiSuccess<T> | AiError;

// Forma mínima de `Response`: evita depender de los tipos DOM en React Native.
export interface AiResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export interface AiDeps {
  apiBase: string;
  useMocks: boolean;
  getToken: () => Promise<string | null>;
  refreshToken?: () => Promise<string | null>;
  fetch: (url: string, init: RequestInit) => Promise<AiResponse>;
  timeoutMs?: number;
  mockDelayMs?: number;
}

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MOCK_DELAY_MS = 2000;

function sleep(ms: number) {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function httpError(status: number): AiError {
  if (status === 401) {
    return { ok: false, code: 'unauthorized', message: 'Tu sesión venció; volvé a iniciar sesión', status };
  }
  if (status === 403) {
    return { ok: false, code: 'forbidden', message: 'No tenés permiso para esta operación', status };
  }
  if (status === 429) {
    return { ok: false, code: 'rate_limited', message: 'Demasiadas solicitudes; probá en un minuto', status };
  }
  if (status >= 500) {
    return { ok: false, code: 'server', message: 'El servicio de IA no está disponible', status };
  }
  return { ok: false, code: 'client', message: `El backend rechazó la solicitud (${status})`, status };
}

interface Attempt {
  status: number;
  data?: unknown;
  error?: AiError;
}

async function attempt(deps: AiDeps, url: string, token: string, body: unknown): Promise<Attempt> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS) : null;

  let response: AiResponse;
  try {
    response = await deps.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
  } catch (e) {
    const aborted = (e as { name?: string } | null)?.name === 'AbortError';
    return {
      status: 0,
      error: aborted
        ? { ok: false, code: 'timeout', message: 'La IA tardó demasiado en responder' }
        : { ok: false, code: 'network', message: 'Sin conexión con el backend de IA' },
    };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response.ok) return { status: response.status, error: httpError(response.status) };

  try {
    return { status: response.status, data: await response.json() };
  } catch {
    return {
      status: response.status,
      error: { ok: false, code: 'bad_response', message: 'Respuesta inválida del backend', status: response.status },
    };
  }
}

function finalize<T>(result: Attempt): AiResult<T> {
  if (result.error) return result.error;
  return { ok: true, data: result.data as T, source: 'server' };
}

async function refreshedToken(deps: AiDeps): Promise<string | null> {
  if (!deps.refreshToken) return null;
  try {
    return await deps.refreshToken();
  } catch {
    return null;
  }
}

/** Respuestas quemadas para desarrollo sin backend. Siempre marcadas `mock`. */
export function mockAiResponse(path: AiPath, body: Record<string, unknown>): unknown {
  if (path === '/ai/boundary') {
    const input = String(body.input ?? '');
    return {
      mock: true,
      options: [
        `Firme: "Gracias por tu mensaje. Ya decidimos: ${input.slice(0, 40)}… no habrá cambios."`,
        'Cálida: "¡Te queremos! Por logística no podemos sumar más, pero te guardamos un lugar especial en la fiesta."',
        'Neutra: "Anotado. Lo evaluamos con el/la planner y te confirmamos por este medio."',
      ],
    };
  }
  if (path === '/ai/scraper') {
    return { query: String(body.query ?? ''), avgRange: 'USD 400-1200', source: 'mock offline', mock: true };
  }
  return {
    eventId: String(body.eventId ?? ''),
    chased: 9,
    note: 'mock: 9 pendientes con recordatorio programado',
    mock: true,
  };
}

export async function requestAi<T>(
  deps: AiDeps,
  path: AiPath,
  body: Record<string, unknown>,
): Promise<AiResult<T>> {
  const base = deps.apiBase.trim().replace(/\/+$/, '');

  if (!base) {
    if (!deps.useMocks) {
      return { ok: false, code: 'no_backend', message: 'El backend de IA no está configurado' };
    }
    await sleep(deps.mockDelayMs ?? DEFAULT_MOCK_DELAY_MS);
    return { ok: true, data: mockAiResponse(path, body) as T, source: 'mock' };
  }

  // Modo demo explícito: no se toca la red (mismo contrato que antes).
  if (deps.useMocks) {
    await sleep(deps.mockDelayMs ?? DEFAULT_MOCK_DELAY_MS);
    return { ok: true, data: mockAiResponse(path, body) as T, source: 'mock' };
  }

  const token = await deps.getToken();
  if (!token) {
    return { ok: false, code: 'no_session', message: 'Iniciá sesión para usar la IA' };
  }

  const url = `${base}${path}`;
  let result = await attempt(deps, url, token, body);

  // Un 401 casi siempre es el access token vencido: refrescar y reintentar una vez.
  if (result.error?.code === 'unauthorized') {
    const fresh = await refreshedToken(deps);
    if (fresh && fresh !== token) result = await attempt(deps, url, fresh, body);
  }

  return finalize<T>(result);
}
