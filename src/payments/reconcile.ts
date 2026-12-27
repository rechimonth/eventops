// HITO 78: "Conciliar cobros" desde el panel del organizador.
//
// El webhook (HITO 72) enlaza pagos en tiempo real y la conciliación del
// servidor (HITO 77) recupera los que se perdieron por reintentos finitos, pero
// esa capacidad no tenía botón: el organizador no podía pedirla. Este módulo
// puro (sin React ni red) arma el cuerpo de `POST /payments/reconcile`, valida
// la respuesta y compone el resumen que se muestra.
//
// El transporte vive en `lib/paymentsClient` y la UI en
// `payments/PaymentsReconcile`. El servidor ya verifica propiedad con RLS; esta
// validación sólo evita mandar un request que va a fallar con 400.

/** Mismo patrón de uuid que usa el servidor (`looksLikeEventId`). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RECONCILE_PATH = '/payments/reconcile';

export type ReconcileErrorCode =
  | 'invalid_event_id'
  | 'no_backend'
  | 'no_session'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'unavailable'
  | 'server'
  | 'client'
  | 'network'
  | 'timeout'
  | 'bad_response';

export const RECONCILE_ERROR_TEXT: Record<ReconcileErrorCode, string> = {
  invalid_event_id: 'El evento no es válido.',
  no_backend: 'El backend no está configurado (falta EXPO_PUBLIC_API_URL).',
  no_session: 'Iniciá sesión para conciliar cobros.',
  unauthorized: 'Tu sesión venció; volvé a iniciar sesión.',
  forbidden: 'No sos el dueño de este evento, así que no podés conciliar sus cobros.',
  rate_limited: 'Demasiadas solicitudes; esperá un minuto y reintentá.',
  unavailable: 'Mercado Pago no está disponible en este momento; reintentá en unos minutos.',
  server: 'El servidor falló al conciliar los cobros.',
  client: 'El backend rechazó la solicitud.',
  network: 'Sin conexión con el backend.',
  timeout: 'El backend tardó demasiado en responder.',
  bad_response: 'Respuesta inválida del backend.',
};

export interface ReconcileRequestBody {
  eventId: string;
}

export type ReconcileRequest =
  | { ok: true; body: ReconcileRequestBody }
  | { ok: false; code: ReconcileErrorCode; message: string };

export function buildReconcileRequest(input: { eventId: unknown }): ReconcileRequest {
  const eventId = typeof input.eventId === 'string' ? input.eventId.trim() : '';
  if (!UUID_RE.test(eventId)) {
    return { ok: false, code: 'invalid_event_id', message: RECONCILE_ERROR_TEXT.invalid_event_id };
  }
  return { ok: true, body: { eventId } };
}

/**
 * Respuesta 200 del servidor: `{ found, applied, failed, foreign, skipped }`.
 * Todos son conteos (enteros ≥ 0). Un valor ausente o no entero es una respuesta
 * inválida, no un cero silencioso: mostrar "0 nuevos" cuando el servidor no
 * dijo nada sería mentirle al organizador.
 */
export interface ReconcileResult {
  found: number;
  applied: number;
  failed: number;
  foreign: number;
  skipped: number;
  /** HITO 79: el servidor barrió hasta su tope y quedaron pagos sin revisar. */
  truncated: boolean;
  /**
   * HITO 83: fila desde la que seguirá el próximo barrido; `0` significa que
   * esta corrida llegó al final. `null` si el backend no lo informó.
   */
  nextOffset: number | null;
}

export type ReconcileResponseParse =
  | { ok: true; data: ReconcileResult }
  | { ok: false; code: 'bad_response'; message: string };

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

export function parseReconcileResponse(raw: unknown): ReconcileResponseParse {
  const body = (raw ?? {}) as Record<string, unknown>;
  const found = count(body.found);
  const applied = count(body.applied);
  const failed = count(body.failed);
  const foreign = count(body.foreign);
  const skipped = count(body.skipped);
  // `truncated` es opcional (respuestas anteriores al HITO 79 no lo mandan),
  // pero si viene tiene que ser booleano: un `"true"` string no es un aviso.
  const truncated = body.truncated === undefined ? false : body.truncated;
  // `nextOffset` también es opcional (backend previo al HITO 83), pero un valor
  // presente tiene que ser un entero ≥ 0.
  const rawNext = body.nextOffset;
  const nextOffset = rawNext === undefined ? null : count(rawNext);
  if (
    found === null ||
    applied === null ||
    failed === null ||
    foreign === null ||
    skipped === null ||
    typeof truncated !== 'boolean' ||
    (rawNext !== undefined && nextOffset === null)
  ) {
    return { ok: false, code: 'bad_response', message: RECONCILE_ERROR_TEXT.bad_response };
  }
  return { ok: true, data: { found, applied, failed, foreign, skipped, truncated, nextOffset } };
}

/** Resumen del organizador: qué revisó Mercado Pago y cuánto se registró. */
export function reconcileSummaryText(result: ReconcileResult): string {
  const parts: string[] = [];
  if (result.found === 0) {
    parts.push('Sin pagos nuevos en Mercado Pago.');
  } else {
    parts.push(
      `${result.found} pago${result.found === 1 ? '' : 's'} revisado${result.found === 1 ? '' : 's'}`,
      `${result.applied} nuevo${result.applied === 1 ? '' : 's'}`,
    );
  }
  if (result.failed > 0) parts.push(`${result.failed} con error`);
  if (result.skipped > 0) parts.push(`${result.skipped} ilegible${result.skipped === 1 ? '' : 's'}`);
  // `foreign` no debería aparecer (el upstream filtra por event_id), pero si
  // surge es una señal de que algo devolvió pagos ajenos: se muestra, no se oculta.
  if (result.foreign > 0) parts.push(`${result.foreign} ajeno${result.foreign === 1 ? '' : 's'}`);
  // Revisión incompleta: hay más pagos de los que entraron en el barrido. Desde
  // el HITO 83 la próxima corrida no repite lo ya revisado: sigue donde quedó.
  if (result.truncated) {
    parts.push('quedaron pagos sin revisar: volvé a conciliar y sigue donde quedó');
  }
  return parts.join(' · ');
}
