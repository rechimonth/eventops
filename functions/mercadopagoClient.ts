// HITO 72: cliente mínimo de la API de Mercado Pago para leer un pago.
//
// Sin SDK: una sola llamada GET, token por `Authorization`, timeout propio y
// un resultado que distingue "no existe" (terminal, no reintentar) de "no pude
// preguntar" (transitorio, el webhook responde 503 para que Mercado Pago
// reintente). El token nunca se registra ni se devuelve.

import { parseMercadoPagoPayment, type NormalisedPayment } from './mercadopagoPayment';

export const MERCADOPAGO_API_BASE = 'https://api.mercadopago.com';

const PAYMENT_ID = /^[0-9]{1,64}$/;

export type FetchPaymentFailureReason =
  | 'missing_token'
  | 'invalid_payment_id'
  | 'not_found'
  | 'upstream_error'
  | 'invalid_response'
  | 'timeout';

export type FetchPaymentResult =
  | { ok: true; payment: NormalisedPayment }
  | { ok: false; reason: FetchPaymentFailureReason };

export interface FetchPaymentInput {
  paymentId: string;
  accessToken?: string | null;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
}

/**
 * ¿Tiene sentido que Mercado Pago reintente? `not_found` e `invalid_payment_id`
 * son terminales: reintentar no cambia el resultado y sólo genera ruido.
 */
export function isRetryablePaymentFailure(reason: FetchPaymentFailureReason): boolean {
  return reason !== 'not_found' && reason !== 'invalid_payment_id';
}

export async function fetchMercadoPagoPayment({
  paymentId,
  accessToken,
  fetchImpl,
  apiBase = MERCADOPAGO_API_BASE,
  timeoutMs = 8000,
}: FetchPaymentInput): Promise<FetchPaymentResult> {
  const token = accessToken?.trim();
  if (!token) return { ok: false, reason: 'missing_token' };
  if (!PAYMENT_ID.test(paymentId ?? '')) return { ok: false, reason: 'invalid_payment_id' };

  const doFetch = fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await doFetch(`${apiBase}/v1/payments/${paymentId}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = (error as { name?: string })?.name === 'AbortError';
    return { ok: false, reason: aborted ? 'timeout' : 'upstream_error' };
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 404) return { ok: false, reason: 'not_found' };
  if (!response.ok) return { ok: false, reason: 'upstream_error' };

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { ok: false, reason: 'invalid_response' };
  }

  const parsed = parseMercadoPagoPayment(raw);
  if (!parsed.ok) return { ok: false, reason: 'invalid_response' };
  return { ok: true, payment: parsed.payment };
}

// ── HITO 75: crear una preferencia de checkout ───────────────────────────
//
// Misma disciplina que la lectura de pagos: sin SDK, token por `Authorization`,
// timeout propio y un resultado que distingue "mal configurado" (sin token) de
// "no pude crear la preferencia" (transitorio → 502/503 en la ruta). El token
// nunca se registra ni se devuelve.

export type CreatePreferenceFailureReason =
  | 'missing_token'
  | 'upstream_error'
  | 'invalid_response'
  | 'timeout';

export type CreatePreferenceResult =
  | { ok: true; preferenceId: string; initPoint: string; sandboxInitPoint: string | null }
  | { ok: false; reason: CreatePreferenceFailureReason };

export interface CreatePreferenceInput {
  payload: unknown;
  accessToken?: string | null;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
}

const asId = (value: unknown): string | null => {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
};

/**
 * Llama a `POST /checkout/preferences`. Devuelve `id` e `init_point`; un
 * `init_point` ausente se trata como respuesta inválida (la app no tendría a
 * dónde mandar al invitado).
 */
export async function createMercadoPagoPreference({
  payload,
  accessToken,
  fetchImpl,
  apiBase = MERCADOPAGO_API_BASE,
  timeoutMs = 10000,
}: CreatePreferenceInput): Promise<CreatePreferenceResult> {
  const token = accessToken?.trim();
  if (!token) return { ok: false, reason: 'missing_token' };

  const doFetch = fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await doFetch(`${apiBase}/checkout/preferences`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload ?? {}),
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = (error as { name?: string })?.name === 'AbortError';
    return { ok: false, reason: aborted ? 'timeout' : 'upstream_error' };
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) return { ok: false, reason: 'upstream_error' };

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { ok: false, reason: 'invalid_response' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid_response' };
  }

  const body = raw as Record<string, unknown>;
  const preferenceId = asId(body.id);
  const initPoint = typeof body.init_point === 'string' ? body.init_point.trim() : '';
  if (!preferenceId || !initPoint) return { ok: false, reason: 'invalid_response' };

  const sandbox = typeof body.sandbox_init_point === 'string' ? body.sandbox_init_point.trim() : '';
  return {
    ok: true,
    preferenceId,
    initPoint,
    sandboxInitPoint: sandbox || null,
  };
}
