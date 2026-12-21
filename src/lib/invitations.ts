// Invitaciones para personas que todavía no tienen cuenta (HITO 33).
//
// A diferencia de `inviteMember.ts` (HITO 31, que resuelve email -> user_id para
// alguien YA registrado), acá la invitación queda pendiente hasta que la persona
// se registra y acepta con su sesión. El contrato con la base (0013):
//
//   * el propietario crea/lista/revoca invitaciones de su evento (RLS);
//   * el invitado NO lee la tabla: acepta por el RPC `accept_event_invitation`;
//   * el RPC compara el email de la invitación con el claim `email` del JWT.
//
// Este módulo es puro (sin Supabase ni React) para poder probar el formato del
// token, el enlace y la traducción de estados sin red.

import { normalizeEmail } from './inviteMember';
import { isMemberRole, type MemberRole } from './team';

export const INVITE_TOKEN_LENGTH = 32;
export const INVITE_TOKEN_RE = /^[a-f0-9]{32}$/;
export const INVITATION_TTL_DAYS = 14;
export const INVITE_LINK_BASE = 'eventops://invite';

export type AcceptStatus =
  | 'accepted'
  | 'already_owner'
  | 'already_used'
  | 'email_mismatch'
  | 'expired'
  | 'not_found'
  | 'unauthenticated'
  | 'unknown';

export interface AcceptOutcome {
  ok: boolean;
  status: AcceptStatus;
  message: string;
  eventId?: string;
  role?: MemberRole;
}

const ACCEPT_MESSAGES: Record<AcceptStatus, string> = {
  accepted: 'Invitación aceptada',
  already_owner: 'Ya sos el propietario de este evento',
  already_used: 'Esta invitación ya fue utilizada',
  email_mismatch: 'Esta invitación es para otra dirección de email',
  expired: 'La invitación venció; pedile al organizador que te invite de nuevo',
  not_found: 'El enlace de invitación no es válido',
  unauthenticated: 'Necesitás iniciar sesión para aceptar la invitación',
  unknown: 'No se pudo aceptar la invitación',
};

export function acceptStatusMessage(status: AcceptStatus): string {
  return ACCEPT_MESSAGES[status];
}

/** Tokens válidos: 32 hex en minúsculas (128 bits, mismo criterio que 0009). */
export function isValidInviteToken(value: unknown): value is string {
  return typeof value === 'string' && INVITE_TOKEN_RE.test(value);
}

/**
 * Acepta tanto el token suelto como un enlace (`eventops://invite/<token>` o
 * `https://…/invite/<token>`). Devuelve `null` si no hay un token válido.
 */
export function parseInviteToken(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (INVITE_TOKEN_RE.test(raw)) return raw;
  const last = raw.split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop() ?? '';
  return INVITE_TOKEN_RE.test(last) ? last : null;
}

export function buildInviteLink(token: string, base: string = INVITE_LINK_BASE): string {
  if (!isValidInviteToken(token)) {
    throw new Error('Token de invitación inválido');
  }
  return `${base.replace(/\/+$/, '')}/${token}`;
}

/** `true` si la invitación ya no puede aceptarse en `now` (ms). */
export function isInvitationExpired(expiresAt: string | number | Date, now: number = Date.now()): boolean {
  const at = expiresAt instanceof Date ? expiresAt.getTime() : new Date(expiresAt).getTime();
  if (!Number.isFinite(at)) return true;
  return at <= now;
}

export type InvitationDraft =
  | { ok: true; email: string; role: MemberRole }
  | { ok: false; code: 'invalid_email' | 'invalid_role' };

/** Normaliza y valida el borrador antes de tocar la red. */
export function validateInvitationDraft(email: unknown, role: unknown): InvitationDraft {
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, code: 'invalid_email' };
  if (!isMemberRole(role)) return { ok: false, code: 'invalid_role' };
  return { ok: true, email: normalized, role };
}

/**
 * Traduce la respuesta del RPC a un resultado tipado. La base devuelve
 * `{status, event_id?, role?}`; cualquier otra cosa se trata como `unknown`
 * (nunca se inventa un éxito).
 */
export function parseAcceptResult(raw: unknown): AcceptOutcome {
  const status =
    raw && typeof raw === 'object' && typeof (raw as { status?: unknown }).status === 'string'
      ? ((raw as { status: string }).status as AcceptStatus)
      : 'unknown';

  const known: AcceptStatus =
    status in ACCEPT_MESSAGES ? status : 'unknown';
  const ok = known === 'accepted' || known === 'already_owner';

  const source = (raw ?? {}) as { event_id?: unknown; role?: unknown };
  const eventId =
    typeof source.event_id === 'string' && source.event_id.length > 0 ? source.event_id : undefined;
  const role = isMemberRole(source.role) ? source.role : undefined;

  return { ok, status: known, message: ACCEPT_MESSAGES[known], eventId, role };
}
