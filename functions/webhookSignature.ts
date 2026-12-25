import { createHmac, timingSafeEqual } from 'node:crypto';

// HITO 70: verificación de la firma de los webhooks de Mercado Pago.
//
// Antes, `/webhooks/mercadopago` comparaba el header `x-signature` con el
// secreto en claro (`sig !== process.env.MERCADOPAGO_WEBHOOK_SECRET`). Eso
// tenía tres defectos: el secreto viajaba como bearer (quien lo viera una vez
// podía firmar cualquier notificación para siempre), la comparación no era de
// tiempo constante, y nada ataba la firma al contenido ni al momento, así que
// una notificación capturada se podía reenviar cambiando `x-request-id`.
//
// Formato vigente (Mercado Pago firma cada entrega):
//   x-signature: ts=<unix en segundos>,v1=<hmac-sha256 en hex>
//   manifest   = "id:<data.id>;request-id:<x-request-id>;ts:<ts>;"
// Los pares cuyo valor falta se omiten y `ts` va siempre, igual que el
// validador del SDK oficial: si el manifest se construye distinto, las
// notificaciones legítimas fallan.
//
// La firma NO cubre el cuerpo: Mercado Pago no lo incluye en el manifest. La
// autenticidad viene del secreto; la frescura, de `ts`.

export type SignatureFailureReason =
  | 'missing_secret'
  | 'missing_signature_header'
  | 'malformed_signature_header'
  | 'missing_timestamp'
  | 'missing_hash'
  | 'signature_mismatch'
  | 'timestamp_out_of_tolerance';

export interface VerifySignatureInput {
  /** Header `x-signature` tal como llega del framework (puede ser array). */
  xSignature?: string | string[] | null;
  /** Header `x-request-id`. */
  xRequestId?: string | string[] | null;
  /** Query `data.id` (el SDK también acepta `data_id`). */
  dataId?: string | string[] | null;
  /** Secreto de firma de la aplicación (panel de Mercado Pago). */
  secret?: string | null;
  /** Deriva máxima aceptada entre `ts` y `now`, en segundos. */
  toleranceSeconds?: number;
  /** Epoch en ms; inyectable para pruebas deterministas. */
  now?: number;
}

export type VerifySignatureResult = { ok: true } | { ok: false; reason: SignatureFailureReason };

const VERSION_KEY = /^v\d+$/;

/** Normaliza un header/query de Express a string no vacío. */
export function normaliseSignaturePart(value: string | string[] | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Separa `ts` de los hashes `vN`; las claves desconocidas se ignoran. */
export function parseSignatureHeader(header: string): { ts?: string; hashes: Record<string, string> } {
  const hashes: Record<string, string> = {};
  let ts: string | undefined;
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (!key || !value) continue;
    if (key === 'ts') ts = value;
    else if (VERSION_KEY.test(key)) hashes[key] = value;
  }
  return { ts, hashes };
}

/** Manifest firmado por Mercado Pago; `;` final incluido. */
export function buildManifest(
  dataId: string | undefined,
  requestId: string | undefined,
  ts: string,
): string {
  const parts: string[] = [];
  if (dataId) parts.push(`id:${dataId}`);
  if (requestId) parts.push(`request-id:${requestId}`);
  parts.push(`ts:${ts}`);
  return `${parts.join(';')};`;
}

/** Comparación de hex en tiempo constante; la longitud distinta no filtra. */
export function constantTimeEqualsHex(a: string, b: string): boolean {
  if (Buffer.byteLength(a) !== Buffer.byteLength(b)) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function signManifest(secret: string, manifest: string): string {
  return createHmac('sha256', secret).update(manifest).digest('hex');
}

/**
 * Verifica una notificación. Falla cerrado: sin secreto configurado no hay
 * firma aceptable, porque el manifest vacío sería forjable por cualquiera.
 */
export function verifyMercadoPagoSignature(input: VerifySignatureInput): VerifySignatureResult {
  const secret = normaliseSignaturePart(input.secret);
  if (!secret) return { ok: false, reason: 'missing_secret' };

  const header = normaliseSignaturePart(input.xSignature);
  if (!header) return { ok: false, reason: 'missing_signature_header' };

  const { ts, hashes } = parseSignatureHeader(header);
  if (!ts && Object.keys(hashes).length === 0) {
    return { ok: false, reason: 'malformed_signature_header' };
  }
  if (!ts) return { ok: false, reason: 'missing_timestamp' };
  if (!/^\d+$/.test(ts)) return { ok: false, reason: 'malformed_signature_header' };

  const received = hashes.v1;
  if (!received) return { ok: false, reason: 'missing_hash' };

  const manifest = buildManifest(
    normaliseSignaturePart(input.dataId),
    normaliseSignaturePart(input.xRequestId),
    ts,
  );
  if (!constantTimeEqualsHex(signManifest(secret, manifest), received)) {
    return { ok: false, reason: 'signature_mismatch' };
  }

  if (input.toleranceSeconds !== undefined) {
    const now = input.now ?? Date.now();
    const driftSeconds = Math.abs(now - Number(ts) * 1000) / 1000;
    if (driftSeconds > input.toleranceSeconds) {
      return { ok: false, reason: 'timestamp_out_of_tolerance' };
    }
  }

  return { ok: true };
}
