// HITO 76: transporte de `POST /payments/checkout`.
//
// El backend exige `Authorization: Bearer <jwt>` y comprueba la pertenencia con
// el cliente del usuario (nunca `service_role`), así que este cliente sólo
// reenvía el access token de la sesión. Un 401 se reintenta una vez con la
// sesión refrescada, igual que `aiClient`.
//
// Módulo puro de React: `fetch`, el token y los temporizadores se inyectan.

import {
  CHECKOUT_PATH,
  checkoutErrorMessage,
  parseCheckoutResponse,
  type CheckoutErrorCode,
  type CheckoutLink,
  type CheckoutRequestBody,
} from '../payments/checkout';
import {
  RECONCILE_ERROR_TEXT,
  RECONCILE_PATH,
  parseReconcileResponse,
  type ReconcileErrorCode,
  type ReconcileRequestBody,
  type ReconcileResult,
} from '../payments/reconcile';

export type CheckoutSuccess = { ok: true; data: CheckoutLink };
export type CheckoutFailure = {
  ok: false;
  code: CheckoutErrorCode;
  message: string;
  status?: number;
  /** Motivo crudo del 400 (`invalid_amount`, …) para elegir el texto. */
  reason?: string;
};
export type CheckoutResult = CheckoutSuccess | CheckoutFailure;

// Forma mínima de `Response`: evita depender de los tipos DOM en React Native.
export interface CheckoutResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export interface CheckoutDeps {
  apiBase: string;
  getToken: () => Promise<string | null>;
  refreshToken?: () => Promise<string | null>;
  fetch: (url: string, init: RequestInit) => Promise<CheckoutResponse>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15000;

function failure(
  code: CheckoutErrorCode,
  status?: number,
  reason?: string,
  message?: string,
): CheckoutFailure {
  return {
    ok: false,
    code,
    message: message ?? checkoutErrorMessage(code, reason),
    ...(status !== undefined ? { status } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

async function readReason(response: CheckoutResponse): Promise<string | undefined> {
  try {
    const body = (await response.json()) as Record<string, unknown> | null;
    const error = body?.error;
    return typeof error === 'string' ? error : undefined;
  } catch {
    return undefined;
  }
}

function httpFailure(status: number, reason?: string): CheckoutFailure {
  if (status === 401) return failure('unauthorized', status);
  if (status === 403) return failure('forbidden', status);
  if (status === 400) return failure('invalid_request', status, reason);
  if (status === 429) return failure('rate_limited', status);
  // 502 (upstream) y 503 (sin token de MP) son "reintentá más tarde".
  if (status === 502 || status === 503) return failure('unavailable', status);
  if (status >= 500) return failure('server', status);
  return failure('client', status);
}

interface Attempt {
  status: number;
  result: CheckoutResult;
}

async function attempt(
  deps: CheckoutDeps,
  url: string,
  token: string,
  body: CheckoutRequestBody,
): Promise<Attempt> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    : null;

  let response: CheckoutResponse;
  try {
    response = await deps.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (error) {
    const aborted = (error as { name?: string } | null)?.name === 'AbortError';
    return { status: 0, result: failure(aborted ? 'timeout' : 'network') };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response.ok) {
    const reason = response.status === 400 ? await readReason(response) : undefined;
    return { status: response.status, result: httpFailure(response.status, reason) };
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { status: response.status, result: failure('bad_response', response.status) };
  }

  const parsed = parseCheckoutResponse(raw);
  if (!parsed.ok) return { status: response.status, result: failure(parsed.code, response.status) };
  return { status: response.status, result: { ok: true, data: parsed.data } };
}

async function refreshedToken(deps: CheckoutDeps): Promise<string | null> {
  if (!deps.refreshToken) return null;
  try {
    return await deps.refreshToken();
  } catch {
    return null;
  }
}

/** Crea la preferencia de cobro del evento. Nunca lanza: devuelve un resultado. */
export async function createPaymentCheckout(
  deps: CheckoutDeps,
  body: CheckoutRequestBody,
): Promise<CheckoutResult> {
  const base = deps.apiBase.trim().replace(/\/+$/, '');
  if (!base) return failure('no_backend');

  const token = await deps.getToken();
  if (!token) return failure('no_session');

  const url = `${base}${CHECKOUT_PATH}`;
  let attemptResult = await attempt(deps, url, token, body);

  if (!attemptResult.result.ok && attemptResult.result.code === 'unauthorized') {
    const fresh = await refreshedToken(deps);
    if (fresh && fresh !== token) attemptResult = await attempt(deps, url, fresh, body);
  }

  return attemptResult.result;
}

// HITO 78: transporte de `POST /payments/reconcile`. Mismo borde que el checkout
// (JWT + refresco único en 401) pero clasificado con el vocabulario de
// conciliación y validado con `parseReconcileResponse`.

export type ReconcileClientSuccess = { ok: true; data: ReconcileResult };
export type ReconcileClientFailure = {
  ok: false;
  code: ReconcileErrorCode;
  message: string;
  status?: number;
};
export type ReconcileClientResult = ReconcileClientSuccess | ReconcileClientFailure;

function reconcileFailure(code: ReconcileErrorCode, status?: number): ReconcileClientFailure {
  return {
    ok: false,
    code,
    message: RECONCILE_ERROR_TEXT[code],
    ...(status !== undefined ? { status } : {}),
  };
}

function reconcileHttpFailure(status: number): ReconcileClientFailure {
  if (status === 401) return reconcileFailure('unauthorized', status);
  if (status === 403) return reconcileFailure('forbidden', status);
  if (status === 400) return reconcileFailure('invalid_event_id', status);
  if (status === 429) return reconcileFailure('rate_limited', status);
  // 502 (upstream) y 503 (sin token de MP) son "reintentá más tarde".
  if (status === 502 || status === 503) return reconcileFailure('unavailable', status);
  if (status >= 500) return reconcileFailure('server', status);
  return reconcileFailure('client', status);
}

interface ReconcileAttempt {
  status: number;
  result: ReconcileClientResult;
}

async function reconcileAttempt(
  deps: CheckoutDeps,
  url: string,
  token: string,
  body: ReconcileRequestBody,
): Promise<ReconcileAttempt> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    : null;

  let response: CheckoutResponse;
  try {
    response = await deps.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (error) {
    const aborted = (error as { name?: string } | null)?.name === 'AbortError';
    return { status: 0, result: reconcileFailure(aborted ? 'timeout' : 'network') };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response.ok) {
    return { status: response.status, result: reconcileHttpFailure(response.status) };
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { status: response.status, result: reconcileFailure('bad_response', response.status) };
  }

  const parsed = parseReconcileResponse(raw);
  if (!parsed.ok) {
    return { status: response.status, result: reconcileFailure(parsed.code, response.status) };
  }
  return { status: response.status, result: { ok: true, data: parsed.data } };
}

/** Pide al backend que concilie los pagos del evento. Nunca lanza. */
export async function reconcileEventPayments(
  deps: CheckoutDeps,
  body: ReconcileRequestBody,
): Promise<ReconcileClientResult> {
  const base = deps.apiBase.trim().replace(/\/+$/, '');
  if (!base) return reconcileFailure('no_backend');

  const token = await deps.getToken();
  if (!token) return reconcileFailure('no_session');

  const url = `${base}${RECONCILE_PATH}`;
  let attemptResult = await reconcileAttempt(deps, url, token, body);

  if (!attemptResult.result.ok && attemptResult.result.code === 'unauthorized') {
    const fresh = await refreshedToken(deps);
    if (fresh && fresh !== token) attemptResult = await reconcileAttempt(deps, url, fresh, body);
  }

  return attemptResult.result;
}
