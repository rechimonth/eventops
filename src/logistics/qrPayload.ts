// Parseo puro del contenido de un QR de proveedor.
// La cámara entrega texto arbitrario: puede ser el token pelado, un deep link
// `eventops://checkin/<token>`, una URL con `?token=`, o un JSON. Nada de esto
// toca red ni WatermelonDB: se testea en CI y el componente solo cablea.

export const MAX_QR_PAYLOAD_LENGTH = 512;
export const MAX_QR_TOKEN_LENGTH = 128;

// El token por defecto es `QR-<uuid>`, pero el alta admite uno propio: se acepta
// un charset conservador (sin espacios ni controles) para no enviar basura a la
// búsqueda local.
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const QUERY_TOKEN_RE = /[?&](?:token|qr|code)=([^&#]+)/i;
const PATH_TOKEN_RE = /\/(?:checkin|qr|p)\/([^/?#]+)\/?$/i;

export function isPlausibleQrToken(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_QR_TOKEN_LENGTH &&
    TOKEN_RE.test(value)
  );
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function fromJson(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'string') return extractQrToken(parsed);
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      for (const key of ['token', 'qr_token', 'code', 'id']) {
        const value = obj[key];
        if (typeof value === 'string') return extractQrToken(value);
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Devuelve el token del proveedor o `null` si el QR no es utilizable.
 * Nunca lanza: un QR roto se descarta, no rompe el check-in.
 */
export function extractQrToken(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_QR_PAYLOAD_LENGTH) return null;

  if (trimmed.startsWith('{')) return fromJson(trimmed);

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const query = QUERY_TOKEN_RE.exec(trimmed);
    if (query) {
      const candidate = safeDecode(query[1]).trim();
      return isPlausibleQrToken(candidate) ? candidate : null;
    }
    const path = PATH_TOKEN_RE.exec(trimmed);
    if (path) {
      const candidate = safeDecode(path[1]).trim();
      return isPlausibleQrToken(candidate) ? candidate : null;
    }
    return null;
  }

  return isPlausibleQrToken(trimmed) ? trimmed : null;
}

export interface ScanGate {
  accept(value: string): boolean;
  reset(): void;
}

/**
 * Evita procesar dos veces el mismo QR: la cámara emite varios frames por
 * segundo y sin esta compuerta un solo gesto dispararía N check-ins.
 */
export function createScanGate(options: { cooldownMs?: number; now?: () => number } = {}): ScanGate {
  const cooldownMs = Math.max(0, options.cooldownMs ?? 1500);
  const now = options.now ?? Date.now;
  let lastValue: string | null = null;
  let lastAt = Number.NEGATIVE_INFINITY;

  return {
    accept(value: string): boolean {
      const at = now();
      if (value === lastValue && at - lastAt < cooldownMs) return false;
      lastValue = value;
      lastAt = at;
      return true;
    },
    reset(): void {
      lastValue = null;
      lastAt = Number.NEGATIVE_INFINITY;
    },
  };
}
