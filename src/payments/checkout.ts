// HITO 76: "Generar cobro" desde el panel del organizador.
//
// Módulo puro (sin React ni red): interpreta lo que el organizador escribe,
// arma el cuerpo de `POST /payments/checkout`, valida la respuesta de Mercado
// Pago y compone el texto para compartir. El transporte vive en
// `lib/paymentsClient` y la UI en `payments/PaymentCheckoutForm`.
//
// El backend ya valida lo mismo (`functions/mercadopagoPreference.ts`): esta
// validación no lo reemplaza, existe para no mandar un request que va a fallar
// y para que el organizador vea el importe interpretado antes de crear el cobro.

import { formatPaymentAmount } from './format';

/** Techo de `numeric(12,2)`, igual que `PREFERENCE_MAX_AMOUNT` del backend. */
export const MAX_CHECKOUT_AMOUNT = 9999999999.99;

const MAX_TITLE = 200;
const MAX_NAME = 80;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY_RE = /^[A-Z]{3}$/;

export const CHECKOUT_PATH = '/payments/checkout';

/** Monedas ofrecidas en la UI. El backend acepta cualquier ISO 4217. */
export const CHECKOUT_CURRENCIES: readonly { code: string; label: string }[] = [
  { code: 'ARS', label: 'Peso argentino' },
  { code: 'USD', label: 'Dólar' },
  { code: 'EUR', label: 'Euro' },
  { code: 'BRL', label: 'Real' },
  { code: 'UYU', label: 'Peso uruguayo' },
  { code: 'CLP', label: 'Peso chileno' },
  { code: 'MXN', label: 'Peso mexicano' },
];

export const DEFAULT_CHECKOUT_CURRENCY = 'ARS';

/** Códigos de fallo: los del servidor (400/403) y los del transporte. */
export type CheckoutErrorCode =
  | 'invalid_event_id'
  | 'invalid_amount'
  | 'invalid_currency'
  | 'invalid_title'
  | 'no_backend'
  | 'no_session'
  | 'unauthorized'
  | 'forbidden'
  | 'invalid_request'
  | 'rate_limited'
  | 'unavailable'
  | 'server'
  | 'client'
  | 'network'
  | 'timeout'
  | 'bad_response';

export const CHECKOUT_ERROR_TEXT: Record<CheckoutErrorCode, string> = {
  invalid_event_id: 'El evento no es válido.',
  invalid_amount: 'Ingresá un importe mayor a cero (máximo 9.999.999.999,99).',
  invalid_currency: 'Elegí una moneda de 3 letras (ISO 4217).',
  invalid_title: 'El título del cobro está vacío o supera los 200 caracteres.',
  no_backend: 'El backend no está configurado (falta EXPO_PUBLIC_API_URL).',
  no_session: 'Iniciá sesión para generar un cobro.',
  unauthorized: 'Tu sesión venció; volvé a iniciar sesión.',
  forbidden: 'No sos el dueño de este evento, así que no podés generarle un cobro.',
  invalid_request: 'El backend rechazó los datos del cobro.',
  rate_limited: 'Demasiadas solicitudes; esperá un minuto y reintentá.',
  unavailable: 'Mercado Pago no está disponible en este momento; reintentá en unos minutos.',
  server: 'El servidor falló al crear el cobro.',
  client: 'El backend rechazó la solicitud.',
  network: 'Sin conexión con el backend.',
  timeout: 'El backend tardó demasiado en responder.',
  bad_response: 'Respuesta inválida del backend.',
};

/** Los cuatro motivos con los que el servidor explica un 400. */
const SERVER_REASONS: readonly CheckoutErrorCode[] = [
  'invalid_event_id',
  'invalid_amount',
  'invalid_currency',
  'invalid_title',
];

/** Texto para la UI: el motivo del servidor manda sobre el genérico. */
export function checkoutErrorMessage(code: CheckoutErrorCode, reason?: unknown): string {
  if (code === 'invalid_request' && typeof reason === 'string') {
    const known = SERVER_REASONS.find((candidate) => candidate === reason);
    if (known) return CHECKOUT_ERROR_TEXT[known];
  }
  return CHECKOUT_ERROR_TEXT[code] ?? CHECKOUT_ERROR_TEXT.invalid_request;
}

export type AmountParseReason = 'empty' | 'invalid_amount' | 'too_large';
export type AmountParse = { ok: true; amount: number } | { ok: false; reason: AmountParseReason };

function hasValidGrouping(integerPart: string, groupSeparator: string): boolean {
  const groups = integerPart.split(groupSeparator);
  if (groups.length < 2) return false;
  if (!/^\d{1,3}$/.test(groups[0])) return false;
  return groups.slice(1).every((group) => /^\d{3}$/.test(group));
}

/**
 * Devuelve los dígitos en forma canónica (`1234.56`) o `null` si el separador
 * está mal usado. Regla: con ambos separadores presentes gana como decimal el
 * último que aparece; un separador único seguido de 3 dígitos es agrupación de
 * miles (`1.500` = 1500, convención local) y en cualquier otro caso es decimal;
 * varios separadores iguales son siempre miles. El panel muestra el importe
 * interpretado antes de cobrar, así que la ambigüedad nunca es silenciosa.
 */
function normalizeAmountDigits(digits: string): string | null {
  const dots = digits.split('.').length - 1;
  const commas = digits.split(',').length - 1;

  if (dots > 0 && commas > 0) {
    const decimalSeparator = digits.lastIndexOf(',') > digits.lastIndexOf('.') ? ',' : '.';
    const groupSeparator = decimalSeparator === ',' ? '.' : ',';
    const parts = digits.split(decimalSeparator);
    if (parts.length !== 2) return null;
    const [integerPart, fraction] = parts;
    if (!integerPart || fraction.length === 0 || fraction.length > 2) return null;
    if (!hasValidGrouping(integerPart, groupSeparator)) return null;
    return `${integerPart.split(groupSeparator).join('')}.${fraction}`;
  }

  const separator = dots > 0 ? '.' : commas > 0 ? ',' : '';
  if (!separator) return digits;

  const parts = digits.split(separator);
  if (parts.length === 2) {
    const [integerPart, fraction] = parts;
    if (!integerPart || fraction.length === 0) return null;
    if (fraction.length === 3) return `${integerPart}${fraction}`;
    if (fraction.length > 2) return null;
    return `${integerPart}.${fraction}`;
  }
  if (!hasValidGrouping(digits, separator)) return null;
  return parts.join('');
}

/**
 * Interpreta el importe escrito a mano. Acepta `$`, espacios y NBSP como ruido,
 * punto o coma como decimal y agrupación de miles. Nunca redondea: si hay más
 * de dos decimales prefiere rechazar antes que cambiar el importe en silencio.
 */
export function parseAmountInput(raw: unknown): AmountParse {
  const text =
    typeof raw === 'number'
      ? String(raw)
      : typeof raw === 'string'
        ? raw.replace(/[\s\u00a0$]/g, '')
        : '';
  if (!text) return { ok: false, reason: 'empty' };

  const match = /^([+-]?)(\d[\d.,]*)$/.exec(text);
  if (!match) return { ok: false, reason: 'invalid_amount' };

  const negative = match[1] === '-';
  const normalized = normalizeAmountDigits(match[2]);
  if (normalized === null) return { ok: false, reason: 'invalid_amount' };

  const value = Number(normalized);
  if (!Number.isFinite(value)) return { ok: false, reason: 'invalid_amount' };

  const amount = Math.round(value * 100) / 100;
  if (negative || amount <= 0) return { ok: false, reason: 'invalid_amount' };
  if (amount > MAX_CHECKOUT_AMOUNT) return { ok: false, reason: 'too_large' };
  return { ok: true, amount };
}

export interface CheckoutRequestInput {
  eventId: unknown;
  /** Lo que escribió el organizador, sin parsear. */
  amount: unknown;
  currency: unknown;
  /** Título explícito; si falta se deriva del nombre del evento. */
  title?: unknown;
  eventName?: unknown;
}

export interface CheckoutRequestBody {
  eventId: string;
  amount: number;
  currency: string;
  title: string;
}

export type CheckoutRequest =
  | { ok: true; body: CheckoutRequestBody }
  | { ok: false; code: CheckoutErrorCode; message: string };

/** Colapsa espacios, quita controles y acota. */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\s+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
    .trim();
}

function failure(code: CheckoutErrorCode, amountReason?: AmountParseReason): CheckoutRequest {
  if (code === 'invalid_amount' && amountReason === 'too_large') {
    return { ok: false, code, message: `El importe no puede superar ${formatPaymentAmount(MAX_CHECKOUT_AMOUNT, null)}.` };
  }
  return { ok: false, code, message: CHECKOUT_ERROR_TEXT[code] };
}

/**
 * Arma el cuerpo de `POST /payments/checkout`. `external_reference` lo agrega
 * el backend: la app nunca lo escribe, igual que con cualquier otro campo
 * interno de Mercado Pago.
 */
export function buildCheckoutRequest(input: CheckoutRequestInput): CheckoutRequest {
  if (typeof input.eventId !== 'string' || !UUID_RE.test(input.eventId.trim())) {
    return failure('invalid_event_id');
  }

  const parsed = parseAmountInput(input.amount);
  if (!parsed.ok) return failure('invalid_amount', parsed.reason);

  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  if (!CURRENCY_RE.test(currency)) return failure('invalid_currency');

  const explicitTitle = cleanText(input.title, MAX_TITLE);
  const eventName = cleanText(input.eventName, MAX_NAME);
  const title = explicitTitle || (eventName ? `Cobro: ${eventName}` : 'Cobro de evento');
  if (!title || title.length > MAX_TITLE) return failure('invalid_title');

  return {
    ok: true,
    body: { eventId: input.eventId.trim(), amount: parsed.amount, currency, title },
  };
}

export interface CheckoutLink {
  preferenceId: string | null;
  /** URL a la que se manda al invitado. Mercado Pago siempre la sirve por https. */
  initPoint: string;
  sandboxInitPoint: string | null;
}

export type CheckoutResponseParse =
  | { ok: true; data: CheckoutLink }
  | { ok: false; code: 'bad_response'; message: string };

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || !url.host) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Valida el 201. Un `init_point` que no sea https se rechaza: compartir un
 * enlace http expondría el checkout y en la app nativa no abriría con la
 * confianza esperada.
 */
export function parseCheckoutResponse(raw: unknown): CheckoutResponseParse {
  const body = (raw ?? {}) as Record<string, unknown>;
  const initPoint = httpsUrl(body.initPoint);
  if (!initPoint) return { ok: false, code: 'bad_response', message: CHECKOUT_ERROR_TEXT.bad_response };

  const preferenceId =
    typeof body.preferenceId === 'string' && body.preferenceId.trim() !== ''
      ? body.preferenceId.trim()
      : null;

  return {
    ok: true,
    data: { preferenceId, initPoint, sandboxInitPoint: httpsUrl(body.sandboxInitPoint) },
  };
}

export interface CheckoutShareInput {
  link: string;
  amount: number;
  currency: string;
  eventName?: unknown;
}

/** Texto para el menú de compartir del sistema. */
export function buildCheckoutShare(input: CheckoutShareInput): { title: string; message: string } {
  const eventName = cleanText(input.eventName, MAX_NAME);
  const amount = formatPaymentAmount(input.amount, input.currency);
  const title = eventName ? `Cobro para ${eventName}` : 'Cobro';
  const about = eventName ? ` de ${eventName}` : '';
  return {
    title,
    message: `Para pagar ${amount}${about} usá este enlace: ${input.link}`,
  };
}
