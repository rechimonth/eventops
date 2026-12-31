// HITO 5: clasificación de errores de sincronización.
// Puro (sin red ni React Native) para poder testearlo en CI.
//
// Antes, syncEngine colapsaba TODO fallo (401, 403/RLS, esquema, red) en un
// estado genérico 'offline'. Eso ocultaba problemas que no se arreglan esperando
// conectividad. Acá se separa el fallo real y se decide si reintentar tiene
// sentido.

export type SyncErrorKind =
  | 'offline' // red caída / timeout: reintentar cuando vuelva la conexión
  | 'auth' // 401 / JWT vencido: el refresh de sesión puede resolverlo
  | 'forbidden' // 403 / RLS: falta permiso, reintentar no lo arregla
  | 'schema' // tabla/columna ausente: falta aplicar una migración
  | 'conflict' // violación de constraint o valor no representable: requiere intervención
  | 'server' // 5xx del backend: transitorio
  | 'crypto' // cifrado en reposo sin llave / dato ilegible: requiere decisión humana
  | 'unknown';

export interface SyncFailure {
  kind: SyncErrorKind;
  message: string;
  code?: string;
  status?: number;
  retriable: boolean;
}

const NETWORK_PATTERNS = [
  /network request failed/i,
  /failed to fetch/i,
  /fetch failed/i,
  /load failed/i,
  /network\s*error/i,
  /econn(reset|refused|aborted)/i,
  /enotfound/i,
  /etimedout/i,
  /timeout/i,
  /offline/i,
  /socket hang up/i,
];

const AUTH_PATTERNS = [/jwt/i, /token.*(expired|invalid)/i, /invalid.*token/i, /not authenticated/i];
const FORBIDDEN_PATTERNS = [
  /row-level security/i,
  /permission denied/i,
  /not authorized/i,
  /insufficient privilege/i,
  /violates row-level/i,
];
const SCHEMA_PATTERNS = [
  /does not exist/i,
  /schema cache/i,
  /unknown (column|table)/i,
  /column .* does not exist/i,
  /relation .* does not exist/i,
];

/**
 * HITO 103: errores en los que el servidor rechaza el VALOR enviado.
 *
 * Reintentar reenvía el mismo payload, así que son permanentes por definición.
 * Clase 22 (`data exception`): overflow numérico, texto demasiado largo,
 * representación inválida de uuid/fecha. De la clase 23 (`integrity
 * constraint`) solo los que no dependen del orden del push: NOT NULL y
 * exclusión. `23505`/`23514`/`23503` no llegan acá: tienen su rama previa
 * (y la FK sí se resuelve empujando el padre primero).
 */
function isPermanentDataCode(code: string | undefined): boolean {
  if (!code) return false;
  return code.startsWith('22') || code === '23502' || code === '23P01';
}

function field(error: unknown, key: string): unknown {
  return error && typeof error === 'object' ? (error as Record<string, unknown>)[key] : undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = field(error, 'message');
  if (typeof message === 'string' && message) return message;
  if (typeof error === 'string' && error) return error;
  return 'Error de sincronización desconocido';
}

function codeOf(error: unknown): string | undefined {
  const code = field(error, 'code');
  if (typeof code === 'string' && code) return code;
  if (typeof code === 'number') return String(code);
  return undefined;
}

function statusOf(error: unknown): number | undefined {
  for (const key of ['status', 'statusCode']) {
    const value = field(error, key);
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  }
  return undefined;
}

const matches = (patterns: RegExp[], text: string) => patterns.some((re) => re.test(text));

/** Clasifica un error de pull/push en un fallo con causa y política de reintento. */
export function classifySyncError(error: unknown): SyncFailure {
  const message = messageOf(error);
  const code = codeOf(error);
  const status = statusOf(error);
  const name = typeof field(error, 'name') === 'string' ? String(field(error, 'name')) : '';

  const base = { message, code, status };

  if (
    status === 401 ||
    code === 'PGRST301' ||
    code === 'PGRST302' ||
    name === 'AuthError' ||
    matches(AUTH_PATTERNS, message)
  ) {
    return { ...base, kind: 'auth', retriable: true };
  }

  if (
    status === 403 ||
    code === '42501' ||
    matches(FORBIDDEN_PATTERNS, message)
  ) {
    return { ...base, kind: 'forbidden', retriable: false };
  }

  if (
    code === '42P01' ||
    code === '42703' ||
    code === '42883' ||
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    matches(SCHEMA_PATTERNS, message)
  ) {
    return { ...base, kind: 'schema', retriable: false };
  }

  if (code === '23505' || code === '23514') {
    return { ...base, kind: 'conflict', retriable: false };
  }
  if (code === '23503') {
    // FK: puede ser orden de push (hijo antes que padre); reintentar sirve.
    return { ...base, kind: 'conflict', retriable: true };
  }

  // HITO 103: el servidor rechaza el VALOR, no la conectividad. Reintentar
  // reenvía el mismo payload, así que nunca se arregla: sin esto el error caía
  // en `unknown` reintentable, `isolateFailures` relanzaba el lote y una sola
  // fila veneno bloqueaba el push de esa tabla para siempre (sin cuarentena ni
  // visibilidad). La clase 22 (data exception) es siempre un problema del
  // valor; de la clase 23 solo los que no dependen del orden del push.
  if (isPermanentDataCode(code)) {
    return { ...base, kind: 'conflict', retriable: false };
  }

  if ((status !== undefined && status >= 500) || code === 'PGRST500') {
    return { ...base, kind: 'server', retriable: true };
  }

  // HITO 54: empujar datos cifrados que no se pueden abrir no es "unknown":
  // reintentar no lo arregla (falta la llave o el dato está corrupto).
  if (
    name === 'FieldCryptoError' ||
    code === 'NO_KEY' ||
    code === 'BAD_KEY' ||
    code === 'MALFORMED'
  ) {
    return { ...base, kind: 'crypto', retriable: false };
  }

  if (matches(NETWORK_PATTERNS, message) || name === 'AbortError' || name === 'TimeoutError') {
    return { ...base, kind: 'offline', retriable: true };
  }

  return { ...base, kind: 'unknown', retriable: true };
}

/** Estado de UI para un fallo. `conflict`/`server`/`unknown` caen en 'error'. */
export type SyncFailureStatus = 'offline' | 'auth' | 'forbidden' | 'schema' | 'error';

export function statusForFailure(failure: SyncFailure): SyncFailureStatus {
  switch (failure.kind) {
    case 'offline':
      return 'offline';
    case 'auth':
      return 'auth';
    case 'forbidden':
      return 'forbidden';
    case 'schema':
      return 'schema';
    case 'crypto':
      return 'error';
    default:
      return 'error';
  }
}

export function isRetriable(error: unknown): boolean {
  return classifySyncError(error).retriable;
}
