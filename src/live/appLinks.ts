// HITO 66: Universal/App Links para que el enlace web de la invitación abra la
// app instalada y caiga directamente en la pantalla de RSVP.
//
// El enlace que comparte el organizador es `<EXPO_PUBLIC_INVITE_BASE_URL>/<slug>`
// (HITO 64). El sistema operativo sólo entrega ese https a la app si el host está
// declarado en el entitlement (iOS `associatedDomains`) o en el intent-filter
// verificado (Android `autoVerify`), y esa declaración se genera en build time
// (plugins/withInviteAppLinks.js). Una vez abierta, la URL llega como ruta y hay
// que traducirla a la ruta interna `/rsvp/<slug>`: eso es lo que hace este
// módulo, sin React.
//
// Reglas deliberadas:
// - `https` y nada más. `http://localhost` sirve para compartir en desarrollo
//   (inviteShare lo permite), pero como app link produciría un entitlement con
//   el host "localhost": el build falla en vez de publicar eso.
// - Sin base configurada no se adivina. Un https entrante devuelve
//   `unconfigured`; sólo se acepta la forma de deep link `rsvp/<slug>`, que es
//   la que el propio esquema `eventops://` produce.
// - El host no es un control de seguridad acá: el SO ya sólo entrega dominios
//   declarados. La capability sigue siendo el slug (128 bits).

import { INVITE_PATH, INVITE_BASE_ENV } from './inviteShare';
import { isValidInviteSlug } from '../lib/inviteSlug';

export { INVITE_BASE_ENV };

export const APP_LINK_SCHEME = 'eventops';
/** Ruta interna de la pantalla pública de RSVP. */
export const INVITE_ROUTE = `/${INVITE_PATH}`;

export type InviteBaseErrorCode = 'missing' | 'unsafe';

export type InviteBaseResult =
  | { ok: true; host: string; pathPrefix: string }
  | { ok: false; code: InviteBaseErrorCode };

export type IncomingInviteReason =
  | 'unconfigured' // enlace https sin EXPO_PUBLIC_INVITE_BASE_URL: no hay landing que reconocer
  | 'not_an_invite' // la ruta no tiene la forma de una invitación
  | 'invalid_slug' // la forma es correcta pero el slug no cumple el formato compartido
  | 'malformed'; // URL o escapado de porcentaje inválido

export type IncomingInvite =
  | { ok: true; slug: string; source: 'app_link' | 'deep_link' }
  | { ok: false; reason: IncomingInviteReason };

export const INCOMING_INVITE_TEXT: Record<IncomingInviteReason, string> = {
  unconfigured: 'Este enlace todavía no abre la app: falta configurar el dominio de invitaciones.',
  not_an_invite: 'Este enlace no corresponde a una invitación de EventOps.',
  invalid_slug: 'El enlace de la invitación está incompleto o dañado.',
  malformed: 'El enlace está dañado.',
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
// Dominio real: sin comodines (un `*` en la base es un error de configuración,
// no un dominio que se pueda verificar) y sin guiones bajos.
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Deriva de la base web el `host` y el `pathPrefix` que necesitan el
 * entitlement de iOS, el intent-filter de Android y los archivos `.well-known`.
 */
export function parseInviteBase(raw: unknown): InviteBaseResult {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { ok: false, code: 'missing' };

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, code: 'unsafe' };
  }

  // Sólo https: `http` y `localhost` no son app links verificables.
  if (url.protocol !== 'https:') return { ok: false, code: 'unsafe' };
  // associatedDomains y AASA se declaran por host, sin puerto.
  if (url.port) return { ok: false, code: 'unsafe' };
  // Credenciales embebidas en la URL no tienen sentido en un enlace público.
  if (url.username || url.password) return { ok: false, code: 'unsafe' };
  // Una query o un hash en la base se comerían el slug al concatenar (mismo
  // motivo que en inviteShare).
  if (url.search || url.hash) return { ok: false, code: 'unsafe' };

  const host = url.hostname.toLowerCase();
  if (!HOST_RE.test(host) || LOCAL_HOSTS.has(host)) return { ok: false, code: 'unsafe' };

  const pathPrefix = url.pathname.replace(/\/+$/, '');
  // Un comodín ampliaría el entitlement a rutas que no son de la landing.
  // (`..` no hace falta: `new URL` ya normaliza el pathname.)
  if (/[*?#]/.test(pathPrefix)) return { ok: false, code: 'unsafe' };

  return { ok: true, host, pathPrefix };
}

/** Ruta interna de Expo Router para un slug, o `null` si el slug no es válido. */
export function inviteRouteForSlug(slug: unknown): string | null {
  if (!isValidInviteSlug(slug)) return null;
  return `${INVITE_ROUTE}/${encodeURIComponent(slug)}`;
}

/**
 * ¿La ruta puede verse sin sesión porque es un enlace de invitación?
 *
 * El guard de `AuthProvider` manda a login todo lo que no reconoce. Un
 * Universal/App Link llega como `/<landing>/<slug>`, así que sin esta excepción
 * el invitado sin cuenta vería el login en vez de su invitación.
 */
export function isPublicInvitePath(segments: readonly string[] | undefined, base: unknown): boolean {
  const parts = (segments ?? []).filter((part) => typeof part === 'string' && part !== '');
  return resolveIncomingInvite({ url: `/${parts.join('/')}`, base }).ok;
}

export interface IncomingInviteRequest {
  /** URL completa (`https://…`, `eventops://…`) o sólo el path (`/invitado/<slug>`). */
  url?: unknown;
  /** Normalmente `process.env.EXPO_PUBLIC_INVITE_BASE_URL`. */
  base?: unknown;
}

function segmentsOf(path: string): string[] | null {
  const out: string[] = [];
  for (const raw of path.split('/')) {
    if (!raw) continue;
    try {
      out.push(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  return out;
}

function fromSegments(segments: string[]): IncomingInvite {
  // Deep link propio: `eventops://rsvp/<slug>` o `/rsvp/<slug>`.
  if (segments.length === 2 && segments[0] === INVITE_PATH) {
    return isValidInviteSlug(segments[1])
      ? { ok: true, slug: segments[1], source: 'deep_link' }
      : { ok: false, reason: 'invalid_slug' };
  }
  return { ok: false, reason: 'not_an_invite' };
}

/**
 * Traduce la URL que abrió la app a un slug de invitación.
 *
 * No hace red ni toca el sistema: recibe lo que entrega el router.
 */
export function resolveIncomingInvite(request: IncomingInviteRequest): IncomingInvite {
  const rawUrl = typeof request.url === 'string' ? request.url.trim() : '';
  if (!rawUrl) return { ok: false, reason: 'not_an_invite' };

  const schemeRe = /^([a-z][a-z0-9+.-]*):\/\//i;
  const schemeMatch = schemeRe.exec(rawUrl);

  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'https') {
      const base = parseInviteBase(request.base);
      if (!base.ok) return { ok: false, reason: 'unconfigured' };

      let url: URL;
      try {
        url = new URL(rawUrl);
      } catch {
        return { ok: false, reason: 'malformed' };
      }
      if (url.hostname.toLowerCase() !== base.host) return { ok: false, reason: 'not_an_invite' };

      const segments = segmentsOf(url.pathname);
      if (!segments) return { ok: false, reason: 'malformed' };
      const prefix = base.pathPrefix ? segmentsOf(base.pathPrefix) ?? [] : [];
      if (segments.length !== prefix.length + 1) return { ok: false, reason: 'not_an_invite' };
      if (prefix.some((part, i) => segments[i] !== part)) return { ok: false, reason: 'not_an_invite' };

      const slug = segments[prefix.length];
      return isValidInviteSlug(slug)
        ? { ok: true, slug, source: 'app_link' }
        : { ok: false, reason: 'invalid_slug' };
    }

    if (scheme === APP_LINK_SCHEME) {
      // `eventops://rsvp/<slug>`: el primer segmento queda como host.
      const rest = rawUrl.slice(schemeMatch[0].length).split(/[?#]/)[0];
      const segments = segmentsOf(rest);
      if (!segments) return { ok: false, reason: 'malformed' };
      return fromSegments(segments);
    }

    return { ok: false, reason: 'not_an_invite' };
  }

  // Path suelto: lo que el router entrega a una ruta catch-all.
  const path = rawUrl.split(/[?#]/)[0];
  const segments = segmentsOf(path);
  if (!segments) return { ok: false, reason: 'malformed' };

  const direct = fromSegments(segments);
  if (direct.ok) return direct;

  const base = parseInviteBase(request.base);
  if (!base.ok) return direct;

  const prefix = base.pathPrefix ? segmentsOf(base.pathPrefix) ?? [] : [];
  if (segments.length !== prefix.length + 1) return { ok: false, reason: 'not_an_invite' };
  if (prefix.some((part, i) => segments[i] !== part)) return { ok: false, reason: 'not_an_invite' };

  const slug = segments[prefix.length];
  return isValidInviteSlug(slug)
    ? { ok: true, slug, source: 'app_link' }
    : { ok: false, reason: 'invalid_slug' };
}
