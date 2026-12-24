// Invitación de colaboradores por email (HITO 31).
//
// `event_members` referencia un `user_id` (UUID de Supabase Auth), pero el
// organizador conoce a las personas por su email. El backend resuelve
// email -> user_id con el Admin API (`service_role`) y escribe la membresía.
// Este módulo es puro (sin Supabase ni React) para poder probar la decisión de
// autorización y el orden de las comprobaciones sin red.
//
// El ORDEN importa: primero se verifica que quien llama sea el propietario del
// evento y SOLO después se consulta el directorio. Si se resolviera el email
// antes, el endpoint serviría de oráculo para averiguar qué emails tienen
// cuenta. Un fallo de autorización y un evento inexistente devuelven lo mismo
// (`not_owner`) para no filtrar la existencia del evento.

import { isMemberRole, type MemberRole } from './team';

export const MAX_EMAIL_LENGTH = 254;

export type InviteFailureCode =
  | 'invalid_input'
  | 'not_owner'
  | 'self'
  | 'not_found'
  | 'already_member'
  | 'error';

export type InviteResult =
  | { ok: true; userId: string }
  | { ok: false; code: InviteFailureCode; message: string };

export interface InviteInput {
  eventId: string;
  email: string;
  role: unknown;
  callerId: string;
}

export interface InviteDeps {
  /** `events.owner_id`, o `null` si el evento no existe. */
  getEventOwner(eventId: string): Promise<string | null>;
  /** `auth.users.id` cuyo email coincide (normalizado), o `null`. */
  lookupUserIdByEmail(email: string): Promise<string | null>;
  isMember(eventId: string, userId: string): Promise<boolean>;
  addMember(eventId: string, userId: string, role: MemberRole): Promise<void>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Recorta, pasa a minúsculas y valida de forma laxa. `null` si no es plausible. */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EMAIL_LENGTH) return null;
  if (/\s/.test(trimmed)) return null;
  if (!EMAIL_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

const MESSAGES: Record<InviteFailureCode, string> = {
  invalid_input: 'Datos de invitación inválidos',
  not_owner: 'No tenés permiso para gestionar este evento',
  self: 'No podés invitarte a vos mismo',
  not_found: 'No hay ninguna cuenta registrada con ese email',
  already_member: 'Ese usuario ya es colaborador',
  error: 'No se pudo completar la invitación',
};

export function inviteMessage(code: InviteFailureCode): string {
  return MESSAGES[code];
}

function fail(code: InviteFailureCode): InviteResult {
  return { ok: false, code, message: MESSAGES[code] };
}

export async function inviteMemberByEmail(
  deps: InviteDeps,
  input: InviteInput,
): Promise<InviteResult> {
  const eventId = typeof input.eventId === 'string' ? input.eventId.trim() : '';
  const callerId = typeof input.callerId === 'string' ? input.callerId.trim() : '';
  const email = normalizeEmail(input.email);
  if (!eventId || !callerId || !email || !isMemberRole(input.role)) {
    return fail('invalid_input');
  }
  const role: MemberRole = input.role;

  try {
    const owner = await deps.getEventOwner(eventId);
    if (!owner || owner !== callerId) return fail('not_owner');

    const userId = await deps.lookupUserIdByEmail(email);
    if (!userId) return fail('not_found');

    if (userId === callerId) return fail('self');
    if (await deps.isMember(eventId, userId)) return fail('already_member');

    await deps.addMember(eventId, userId, role);
    return { ok: true, userId };
  } catch {
    return fail('error');
  }
}
