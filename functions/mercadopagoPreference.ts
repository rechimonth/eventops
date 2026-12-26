// HITO 75: checkout propio del organizador.
//
// Cierra el lazo con el webhook (HITO 72): hasta ahora el procesador sólo
// enlazaba un pago a un evento si `external_reference` ya era el uuid del
// evento, pero nada lo generaba. Aquí se construye el payload de
// `POST /checkout/preferences` con `external_reference = event_id`, de modo que
// el pago que llegue por webhook se asocie solo al evento correcto.
//
// Módulo puro: no toca red ni Supabase. La llamada HTTP y la verificación de
// pertenencia viven en `mercadopagoClient.ts` y en la ruta de `app.ts`.

/** Techo de `numeric(12,2)`, igual que en `private.payments` (0025). */
export const PREFERENCE_MAX_AMOUNT = 9999999999.99;
const MAX_TITLE = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY = /^[A-Z]{3}$/;

export const DEFAULT_PREFERENCE_TITLE = 'Reserva de evento';

export interface PreferenceInput {
  eventId: string;
  title: string;
  /** Importe entero o decimal; se normaliza a 2 decimales. Acepta número o
   *  string numérico porque el cuerpo JSON puede llegar de cualquiera de las
   *  dos formas. */
  amount: unknown;
  currency: string;
  /** URL https pública a la que Mercado Pago enviará las notificaciones. */
  notificationUrl?: string | null;
  /** URL https a la que Mercado Pago redirige al invitado tras pagar. */
  backUrl?: string | null;
}

export interface PreferenceItem {
  title: string;
  quantity: number;
  unit_price: number;
  currency_id: string;
}

export interface PreferencePayload {
  items: PreferenceItem[];
  external_reference: string;
  notification_url?: string;
  back_urls?: { success: string; failure: string; pending: string };
  auto_return?: 'approved';
}

export type BuildPreferenceFailure =
  | 'invalid_event_id'
  | 'invalid_title'
  | 'invalid_amount'
  | 'invalid_currency'
  | 'invalid_notification_url'
  | 'invalid_back_url';

export type BuildPreferenceResult =
  | { ok: true; payload: PreferencePayload }
  | { ok: false; reason: BuildPreferenceFailure };

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.host.length > 0;
  } catch {
    return false;
  }
}

function parseAmount(value: unknown): number | null {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  if (!Number.isFinite(numeric) || numeric <= 0 || numeric > PREFERENCE_MAX_AMOUNT) return null;
  return Math.round(numeric * 100) / 100;
}

/**
 * Valida la entrada y arma el payload de preferencia. Es deliberadamente
 * estricto: un importe no positivo, una moneda que no es ISO 4217 o un
 * `event_id` que no es uuid se rechazan antes de tocar la API de Mercado Pago.
 */
export function buildPreferencePayload(input: PreferenceInput): BuildPreferenceResult {
  if (typeof input.eventId !== 'string' || !UUID.test(input.eventId)) {
    return { ok: false, reason: 'invalid_event_id' };
  }

  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > MAX_TITLE) return { ok: false, reason: 'invalid_title' };

  const amount = parseAmount(input.amount);
  if (amount === null) return { ok: false, reason: 'invalid_amount' };

  const currency =
    typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  if (!CURRENCY.test(currency)) return { ok: false, reason: 'invalid_currency' };

  const payload: PreferencePayload = {
    items: [{ title, quantity: 1, unit_price: amount, currency_id: currency }],
    external_reference: input.eventId,
  };

  if (input.notificationUrl != null && input.notificationUrl !== '') {
    if (!isHttpsUrl(input.notificationUrl)) return { ok: false, reason: 'invalid_notification_url' };
    payload.notification_url = input.notificationUrl;
  }

  if (input.backUrl != null && input.backUrl !== '') {
    if (!isHttpsUrl(input.backUrl)) return { ok: false, reason: 'invalid_back_url' };
    // Mercado Pago sólo aplica `auto_return` cuando hay `back_urls`.
    payload.back_urls = { success: input.backUrl, failure: input.backUrl, pending: input.backUrl };
    payload.auto_return = 'approved';
  }

  return { ok: true, payload };
}
