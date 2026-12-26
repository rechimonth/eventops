// HITO 72: el webhook de Mercado Pago deja de ser sólo un acuse de recibo.
//
// Hasta el HITO 71 la ruta verificaba la firma, deduplicaba la entrega y
// respondía 200 sin mirar el pago. Aquí se normaliza la notificación y el
// recurso que devuelve la API a un vocabulario cerrado. La persistencia y la
// regla de "no retroceder" viven en PostgreSQL (migración 0025), que es el
// único punto seguro ante entregas concurrentes en varias réplicas.

export type PaymentStatus =
  | 'approved'
  | 'authorized'
  | 'pending'
  | 'in_process'
  | 'in_mediation'
  | 'rejected'
  | 'cancelled'
  | 'refunded'
  | 'charged_back'
  | 'unknown';

/** Vocabulario cerrado = el `check` de `private.payments.status` (0025). */
export const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'approved',
  'authorized',
  'pending',
  'in_process',
  'in_mediation',
  'rejected',
  'cancelled',
  'refunded',
  'charged_back',
  'unknown',
];

/** Estados finales: no se abandonan sin información estrictamente más nueva. */
export const TERMINAL_PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'approved',
  'refunded',
  'charged_back',
];

export interface NormalisedPayment {
  /** Id del pago en Mercado Pago (sólo dígitos). */
  id: string;
  status: PaymentStatus;
  statusDetail: string | null;
  externalReference: string | null;
  amount: number;
  /** ISO 4217 en mayúsculas, o null si Mercado Pago no lo manda. */
  currency: string | null;
  liveMode: boolean | null;
  /** `date_last_updated` (o el mejor sustituto) en ISO 8601, o null. */
  lastUpdated: string | null;
}

/** Mercado Pago puede mandar el id como número o como string. */
const PAYMENT_ID = /^[0-9]{1,64}$/;
const CURRENCY = /^[A-Z]{3}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Techo de `numeric(12,2)`. */
const MAX_AMOUNT = 9999999999.99;
const MAX_TEXT = 200;

export type PaymentNotification =
  | { topic: 'payment'; dataId?: string }
  | { topic: 'other'; rawTopic: string }
  | { topic: 'missing' };

const asString = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
};

const pick = (source: unknown, key: string): unknown =>
  source && typeof source === 'object' && !Array.isArray(source)
    ? (source as Record<string, unknown>)[key]
    : undefined;

/**
 * Extrae el tópico y el id de la notificación.
 *
 * Formato vigente: `?type=payment&data.id=<id>`. Formato IPN heredado:
 * `?topic=payment&id=<id>`. El cuerpo (si llega) se usa sólo como respaldo: el
 * `data.id` de la query es el que la firma ata al manifest.
 */
export function parsePaymentNotification(input: {
  query?: unknown;
  body?: unknown;
}): PaymentNotification {
  const { query, body } = input;
  const rawTopic =
    asString(pick(query, 'type')) ??
    asString(pick(query, 'topic')) ??
    asString(pick(body, 'type')) ??
    asString(pick(body, 'topic'));

  if (!rawTopic) return { topic: 'missing' };
  const topic = rawTopic.toLowerCase();
  if (topic !== 'payment') return { topic: 'other', rawTopic };

  const queryData = pick(query, 'data');
  const bodyData = pick(body, 'data');
  const dataId =
    asString(pick(query, 'data.id')) ??
    asString(pick(queryData, 'id')) ??
    asString(pick(query, 'data_id')) ??
    asString(pick(query, 'id')) ??
    asString(pick(bodyData, 'id')) ??
    asString(pick(body, 'data_id')) ??
    asString(pick(body, 'id'));

  return dataId ? { topic: 'payment', dataId } : { topic: 'payment' };
}

export function normalisePaymentStatus(raw: unknown): PaymentStatus {
  const value = asString(raw)?.toLowerCase();
  if (!value) return 'unknown';
  return (PAYMENT_STATUSES as readonly string[]).includes(value)
    ? (value as PaymentStatus)
    : 'unknown';
}

export type ParsePaymentFailure =
  | 'invalid_body'
  | 'invalid_id'
  | 'missing_status'
  | 'invalid_amount';

export type ParsePaymentResult =
  | { ok: true; payment: NormalisedPayment }
  | { ok: false; reason: ParsePaymentFailure };

function parseIsoDate(value: unknown): string | null {
  const raw = asString(value);
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function parseAmount(value: unknown): number | null {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > MAX_AMOUNT) return null;
  // `numeric(12,2)` redondea igual: se normaliza aquí para que el test y la
  // fila guardada digan lo mismo.
  return Math.round(numeric * 100) / 100;
}

/**
 * Valida y normaliza el recurso `/v1/payments/{id}`. Es deliberadamente
 * estricto: un pago sin id, sin estado o sin importe no se guarda a medias (se
 * responde 503 y Mercado Pago reintenta) en vez de inventar valores.
 */
export function parseMercadoPagoPayment(raw: unknown): ParsePaymentResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid_body' };
  }
  const body = raw as Record<string, unknown>;

  const id = asString(body.id);
  if (!id || !PAYMENT_ID.test(id)) return { ok: false, reason: 'invalid_id' };

  const status = asString(body.status);
  if (!status) return { ok: false, reason: 'missing_status' };

  const amount = parseAmount(body.transaction_amount);
  if (amount === null) return { ok: false, reason: 'invalid_amount' };

  const currencyRaw = asString(body.currency_id);
  const currency = currencyRaw && CURRENCY.test(currencyRaw.toUpperCase())
    ? currencyRaw.toUpperCase()
    : null;

  const externalReference = asString(body.external_reference)?.slice(0, MAX_TEXT) ?? null;
  const statusDetail = asString(body.status_detail)?.slice(0, MAX_TEXT) ?? null;
  const liveMode = typeof body.live_mode === 'boolean' ? body.live_mode : null;
  const lastUpdated =
    parseIsoDate(body.date_last_updated) ??
    parseIsoDate(body.date_approved) ??
    parseIsoDate(body.date_created);

  return {
    ok: true,
    payment: {
      id,
      status: normalisePaymentStatus(status),
      statusDetail,
      externalReference,
      amount,
      currency,
      liveMode,
      lastUpdated,
    },
  };
}

export interface RecordPaymentArgs {
  /** La RPC recibe argumentos por nombre: necesita firma de índice. */
  [key: string]: unknown;
  p_mp_payment_id: string;
  p_status: PaymentStatus;
  p_amount: number;
  p_status_detail: string | null;
  p_currency: string | null;
  p_external_reference: string | null;
  p_live_mode: boolean | null;
  p_mp_last_updated: string | null;
}

/** Argumentos de `public.record_payment` (0025). */
export function toRecordPaymentArgs(payment: NormalisedPayment): RecordPaymentArgs {
  return {
    p_mp_payment_id: payment.id,
    p_status: payment.status,
    p_amount: payment.amount,
    p_status_detail: payment.statusDetail,
    p_currency: payment.currency,
    p_external_reference: payment.externalReference,
    p_live_mode: payment.liveMode,
    p_mp_last_updated: payment.lastUpdated,
  };
}

/** `true` si `external_reference` es un uuid: único caso en que se busca evento. */
export function looksLikeEventId(value: string | null | undefined): boolean {
  return typeof value === 'string' && UUID.test(value);
}

export type ParsePaymentSearchResult =
  | { ok: true; payments: NormalisedPayment[]; skipped: number; total: number | null }
  | { ok: false; reason: 'invalid_body' };

/**
 * Valida `/v1/payments/search` (HITO 77). `results` tiene que ser un array; cada
 * elemento se valida con `parseMercadoPagoPayment`. Un registro corrupto se
 * descarta y se cuenta en `skipped` en vez de tumbar la conciliación: un pago
 * mal formado no debe impedir registrar los demás, y nunca se inventa un pago.
 * `total` viene de `paging.total` solo si es un entero ≥ 0.
 */
export function parseMercadoPagoPaymentSearch(raw: unknown): ParsePaymentSearchResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid_body' };
  }
  const body = raw as Record<string, unknown>;
  if (!Array.isArray(body.results)) return { ok: false, reason: 'invalid_body' };

  const payments: NormalisedPayment[] = [];
  let skipped = 0;
  for (const item of body.results) {
    const parsed = parseMercadoPagoPayment(item);
    if (parsed.ok) payments.push(parsed.payment);
    else skipped += 1;
  }

  const rawTotal = pick(pick(body, 'paging'), 'total');
  const total =
    typeof rawTotal === 'number' && Number.isInteger(rawTotal) && rawTotal >= 0 ? rawTotal : null;

  return { ok: true, payments, skipped, total };
}
