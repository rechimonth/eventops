// HITO 64: enlace y compartición de la invitación desde la app del organizador.
//
// Cada invitado ya nace con un `invite_slug` inadivinable (128 bits) y la
// pantalla pública `app/rsvp/[slug].tsx` ya lo consume, pero el organizador no
// tenía forma de producir ni enviar ese enlace: la URL se armaba fuera de la app.
//
// El enlace es la única credencial del invitado, así que este módulo no concatena
// strings a ciegas: valida el slug con el mismo formato que el backend, exige una
// base https (http sólo en localhost para desarrollo) y **no degrada en silencio**
// una base mal escrita a deep link. Un `htp://mi-boda...` que se convirtiera en
// `eventops://...` produciría un enlace que sólo funciona para quien ya tiene la
// app instalada, y el organizador lo enviaría creyendo que es web.
//
// Módulo puro (sin React ni react-native): el `Share` del sistema se inyecta.

import { isValidInviteSlug } from '../lib/inviteSlug';

/** Debe coincidir con `expo.scheme` de app.json (`/rsvp/:slug` es la ruta). */
export const APP_SCHEME = 'eventops';
export const INVITE_PATH = 'rsvp';
/** Variable que lee la app para armar la URL web (la del backend es INVITE_BASE_URL). */
export const INVITE_BASE_ENV = 'EXPO_PUBLIC_INVITE_BASE_URL';

const MAX_NAME_LENGTH = 80;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*$/i;

export type InviteLinkMode = 'web' | 'deep_link';

export type InviteShareErrorCode =
  | 'invalid_slug' // el invitado no tiene una capability válida
  | 'unsafe_base' // EXPO_PUBLIC_INVITE_BASE_URL configurada pero no es una base https usable
  | 'invalid_scheme'; // esquema de deep link mal formado

export const INVITE_SHARE_ERROR_TEXT: Record<InviteShareErrorCode, string> = {
  invalid_slug: 'El invitado no tiene un enlace válido todavía.',
  unsafe_base: 'El enlace web está mal configurado: usá una base https en EXPO_PUBLIC_INVITE_BASE_URL.',
  invalid_scheme: 'El esquema de la app no es válido.',
};

export const DEEP_LINK_WARNING =
  'Enlace de app: sólo abre si el invitado tiene EventOps instalado. ' +
  'Configurá EXPO_PUBLIC_INVITE_BASE_URL para compartir por web.';

export interface InviteShareRequest {
  slug: unknown;
  guestName?: unknown;
  eventName?: unknown;
  /** Normalmente `process.env.EXPO_PUBLIC_INVITE_BASE_URL`. */
  webBase?: unknown;
  /** Normalmente `APP_SCHEME`; se inyecta en las pruebas. */
  scheme?: unknown;
}

export interface InviteSharePlanOk {
  ok: true;
  link: string;
  mode: InviteLinkMode;
  title: string;
  message: string;
  /** Presente sólo en deep link: la UI debe advertirlo antes de enviar. */
  warning?: string;
}

export interface InviteSharePlanError {
  ok: false;
  code: InviteShareErrorCode;
  message: string;
}

export type InviteSharePlan = InviteSharePlanOk | InviteSharePlanError;

export interface ShareApi {
  share(data: { title?: string; message: string }): Promise<{ action?: string }>;
}

export type ShareOutcome =
  | { ok: true; action: 'shared' | 'dismissed' }
  | { ok: false; message: string };

function errorPlan(code: InviteShareErrorCode): InviteSharePlanError {
  return { ok: false, code, message: INVITE_SHARE_ERROR_TEXT[code] };
}

/** Colapsa espacios, quita controles y acota: el chat no es un log. */
function cleanName(value: unknown, max = MAX_NAME_LENGTH): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\s+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
    .trim();
}

type BaseResult = { ok: true; base: string } | { ok: false };

/**
 * Sólo https (o http contra localhost, para desarrollo). Sin query ni hash:
 * una base con `?x=1` se comería el slug al concatenar.
 */
function normalizeWebBase(raw: string): BaseResult {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false };
  }
  const host = url.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) return { ok: false };
  if (url.search || url.hash) return { ok: false };
  const path = url.pathname.replace(/\/+$/, '');
  return { ok: true, base: `${url.origin}${path}` };
}

/**
 * Decide el enlace y el mensaje. No hace red ni toca el sistema.
 */
export function planInviteShare(request: InviteShareRequest): InviteSharePlan {
  const { slug } = request;
  if (!isValidInviteSlug(slug)) return errorPlan('invalid_slug');

  const guest = cleanName(request.guestName);
  const event = cleanName(request.eventName);
  const rawBase = typeof request.webBase === 'string' ? request.webBase.trim() : '';

  let link: string;
  let mode: InviteLinkMode;
  let warning: string | undefined;

  if (rawBase) {
    const base = normalizeWebBase(rawBase);
    if (!base.ok) return errorPlan('unsafe_base');
    // La base es el prefijo de la landing e incluye su ruta (p. ej.
    // `https://mi-boda.eventops.app/invitado`), igual que `inviteUrl()` de
    // src/invites/landing.ts. El deep link, en cambio, usa la ruta de Expo
    // Router (`eventops://rsvp/<slug>`).
    link = `${base.base}/${encodeURIComponent(slug)}`;
    mode = 'web';
  } else {
    const rawScheme = typeof request.scheme === 'string' ? request.scheme.trim() : '';
    const scheme = rawScheme || APP_SCHEME;
    if (!SCHEME_RE.test(scheme)) return errorPlan('invalid_scheme');
    link = `${scheme}://${INVITE_PATH}/${encodeURIComponent(slug)}`;
    mode = 'deep_link';
    warning = DEEP_LINK_WARNING;
  }

  const title = event ? `Invitación a ${event}` : 'Invitación';
  const greeting = guest ? `¡Hola ${guest}!` : '¡Hola!';
  const about = event ? ` Te comparto la invitación a ${event}.` : ' Te comparto la invitación.';
  const message = `${greeting}${about} Confirmá tu asistencia acá: ${link}`;

  return { ok: true, link, mode, title, message, warning };
}

/**
 * Abre el menú de compartir del sistema. `message` ya contiene el enlace, así
 * que no se pasa `url` aparte: en iOS varios destinos lo anexarían y el
 * invitado recibiría el mismo enlace dos veces.
 */
export async function shareInvitePlan(plan: InviteSharePlan, share: ShareApi): Promise<ShareOutcome> {
  if (!plan.ok) return { ok: false, message: plan.message };
  try {
    const result = await share.share({ title: plan.title, message: plan.message });
    return { ok: true, action: result?.action === 'dismissedAction' ? 'dismissed' : 'shared' };
  } catch {
    return { ok: false, message: 'No se pudo abrir el menú de compartir.' };
  }
}
