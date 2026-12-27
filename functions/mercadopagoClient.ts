// HITO 72: cliente mínimo de la API de Mercado Pago para leer un pago.
//
// Sin SDK: una sola llamada GET, token por `Authorization`, timeout propio y
// un resultado que distingue "no existe" (terminal, no reintentar) de "no pude
// preguntar" (transitorio, el webhook responde 503 para que Mercado Pago
// reintente). El token nunca se registra ni se devuelve.

import {
  parseMercadoPagoPayment,
  parseMercadoPagoPaymentSearch,
  type NormalisedPayment,
} from './mercadopagoPayment';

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

// ── HITO 77: reconciliar cobros perdidos ─────────────────────────────────
//
// El webhook (HITO 72) sólo persiste el pago si Mercado Pago llega a notificar.
// Sus reintentos son finitos: si la entrega se pierde, el dinero queda cobrado
// en Mercado Pago pero invisible en el panel. Esta búsqueda permite al dueño
// preguntar "¿qué pagos tiene este evento?" y registrarlos con `record_payment`.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 100;
/** Techo de la conciliación paginada (HITO 79): 10 páginas de 100. */
const DEFAULT_MAX_SEARCH_PAYMENTS = 1000;

export type SearchPaymentsFailureReason =
  | 'missing_token'
  | 'invalid_external_reference'
  | 'upstream_error'
  | 'invalid_response'
  | 'timeout';

export type SearchPaymentsResult =
  | {
      ok: true;
      payments: NormalisedPayment[];
      skipped: number;
      total: number | null;
      /** Sólo en la búsqueda paginada: quedaron páginas sin pedir. */
      truncated?: boolean;
    }
  | { ok: false; reason: SearchPaymentsFailureReason };

export interface SearchPaymentsInput {
  /** `external_reference` con el que se creó el checkout: el uuid del evento. */
  externalReference: string;
  accessToken?: string | null;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
  limit?: number;
  /** Filas a saltear (HITO 79); se acota a ≥ 0. */
  offset?: number;
}

/**
 * Llama a `GET /v1/payments/search` filtrando por `external_reference`.
 * Deliberadamente acota el resultado: ordena por `date_last_updated` desc y
 * pide como máximo `limit` (≤ 100). El llamador debe verificar además que cada
 * pago pertenece al evento pedido — este filtro es del upstream, no una
 * garantía de autorización.
 */
export async function searchMercadoPagoPayments({
  externalReference,
  accessToken,
  fetchImpl,
  apiBase = MERCADOPAGO_API_BASE,
  timeoutMs = 10000,
  limit = DEFAULT_SEARCH_LIMIT,
  offset = 0,
}: SearchPaymentsInput): Promise<SearchPaymentsResult> {
  const token = accessToken?.trim();
  if (!token) return { ok: false, reason: 'missing_token' };
  if (!UUID.test(externalReference ?? '')) {
    return { ok: false, reason: 'invalid_external_reference' };
  }

  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(1, Math.trunc(limit)), MAX_SEARCH_LIMIT)
    : DEFAULT_SEARCH_LIMIT;
  const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
  const query =
    `external_reference=${encodeURIComponent(externalReference)}` +
    `&sort=date_last_updated&criteria=desc&limit=${safeLimit}&offset=${safeOffset}`;

  const doFetch = fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await doFetch(`${apiBase}/v1/payments/search?${query}`, {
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

  if (!response.ok) return { ok: false, reason: 'upstream_error' };

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { ok: false, reason: 'invalid_response' };
  }

  const parsed = parseMercadoPagoPaymentSearch(raw);
  if (!parsed.ok) return { ok: false, reason: 'invalid_response' };
  return { ok: true, payments: parsed.payments, skipped: parsed.skipped, total: parsed.total };
}

export interface SearchAllPaymentsInput
  extends Omit<SearchPaymentsInput, 'limit' | 'offset'> {
  /** Filas por página; se acota a 1..100. */
  pageSize?: number;
  /** Tope de filas a recorrer en esta corrida; al menos una página. */
  maxPayments?: number;
  /**
   * HITO 83: fila desde la que continuar un barrido anterior. El servidor
   * persiste este valor por evento para no repetir siempre el mismo tramo de un
   * evento con más pagos que el tope.
   */
  startOffset?: number;
}

export type SearchAllPaymentsResult =
  | {
      ok: true;
      payments: NormalisedPayment[];
      skipped: number;
      total: number | null;
      /** `true` si se alcanzó `maxPayments` con páginas todavía pendientes. */
      truncated: boolean;
      /**
       * Dónde continuar la próxima corrida: el offset alcanzado si se cortó por
       * el tope, o `0` si esta corrida llegó al final del listado (la próxima
       * vuelve a empezar y así se ven los pagos nuevos).
       */
      nextOffset: number;
    }
  | { ok: false; reason: SearchPaymentsFailureReason };

/**
 * Recorre `/v1/payments/search` por `offset` hasta agotar los resultados
 * (HITO 79). Una sola página dejaba invisibles los pagos de un evento con más
 * de 100 cobros; este barrido los trae todos hasta `maxPayments`.
 *
 * Cualquier fallo de cualquier página aborta el barrido completo: devolver una
 * lista parcial haría que el panel dijera "N revisados" cuando en realidad
 * quedaron pagos sin mirar. `record_payment` es idempotente, así que reintentar
 * es barato.
 *
 * Los pagos se deduplican por `id`: la paginación ordenada por
 * `date_last_updated` puede repetir una fila si se actualiza entre páginas.
 *
 * Continuación (HITO 83): con `startOffset > 0` el barrido arranca en esa fila
 * pero **también** relee la primera página. El upstream ordena por
 * `date_last_updated desc`, así que un pago nuevo entra al principio y quedaría
 * fuera de la revisión hasta que el cursor diera la vuelta.
 */
export async function searchAllMercadoPagoPayments({
  pageSize = MAX_SEARCH_LIMIT,
  maxPayments = DEFAULT_MAX_SEARCH_PAYMENTS,
  startOffset = 0,
  ...input
}: SearchAllPaymentsInput): Promise<SearchAllPaymentsResult> {
  const size = Number.isFinite(pageSize)
    ? Math.min(Math.max(1, Math.trunc(pageSize)), MAX_SEARCH_LIMIT)
    : MAX_SEARCH_LIMIT;
  const cap = Math.max(
    size,
    Number.isFinite(maxPayments) ? Math.trunc(maxPayments) : DEFAULT_MAX_SEARCH_PAYMENTS,
  );
  const from = Number.isFinite(startOffset) ? Math.max(0, Math.trunc(startOffset)) : 0;

  const seen = new Set<string>();
  const payments: NormalisedPayment[] = [];
  let skipped = 0;
  let total: number | null = null;

  if (from > 0) {
    const head = await searchMercadoPagoPayments({ ...input, limit: size, offset: 0 });
    if (!head.ok) return head;
    if (head.total !== null) total = head.total;
    for (const payment of head.payments) {
      if (seen.has(payment.id)) continue;
      seen.add(payment.id);
      payments.push(payment);
    }
    skipped += head.skipped;
  }

  let offset = from;
  for (;;) {
    const page = await searchMercadoPagoPayments({ ...input, limit: size, offset });
    if (!page.ok) return page;
    if (page.total !== null) total = page.total;

    for (const payment of page.payments) {
      if (seen.has(payment.id)) continue;
      seen.add(payment.id);
      payments.push(payment);
    }
    skipped += page.skipped;
    // La paginación avanza por filas crudas: un pago corrupto también ocupa
    // lugar en la página y no contarlo volvería a pedir filas ya vistas.
    const rows = page.payments.length + page.skipped;
    offset += rows;

    if (rows < size) {
      return { ok: true, payments, skipped, total, truncated: false, nextOffset: 0 };
    }
    if (total !== null && offset >= total) {
      return { ok: true, payments, skipped, total, truncated: false, nextOffset: 0 };
    }
    if (offset - from >= cap) {
      return { ok: true, payments, skipped, total, truncated: true, nextOffset: offset };
    }
  }
}
