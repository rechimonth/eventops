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
