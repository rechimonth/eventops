// Acceso a `event_invitations` desde la app (HITO 33).
//
// Es plano de control, no offline: crear/listar/revocar requiere conexión y RLS
// restringe todo al propietario del evento. El invitado nunca lee esta tabla:
// acepta por el RPC `accept_event_invitation`, que valida el email del JWT.
//
// La validación de entrada y la traducción de estados viven en `invitations.ts`
// (puro) para poder probarlas sin red.

import {
  buildInviteLink,
  parseAcceptResult,
  parseInviteToken,
  validateInvitationDraft,
  type AcceptOutcome,
} from './invitations';
import { supabase } from './supabase';
import { isMemberRole, type MemberRole } from './team';

const TABLE = 'event_invitations';
const COLUMNS = 'id,event_id,email,role,created_at,expires_at';

export interface PendingInvitation {
  id: string;
  eventId: string;
  email: string;
  role: MemberRole;
  createdAt: string;
  expiresAt: string;
}

export interface CreatedInvitation extends PendingInvitation {
  token: string;
}

interface InvitationRow {
  id: string;
  event_id: string;
  email: string;
  role: string;
  token?: string | null;
  created_at: string;
  expires_at: string;
}

function toPendingInvitation(row: InvitationRow): PendingInvitation {
  if (!isMemberRole(row.role)) {
    throw new Error(`Rol de invitación inválido: ${row.role}`);
  }
  return {
    id: row.id,
    eventId: row.event_id,
    email: row.email,
    role: row.role,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** Crea una invitación pendiente y devuelve el token para compartir. */
export async function createEventInvitation(
  eventId: string,
  email: string,
  role: unknown,
): Promise<CreatedInvitation> {
  const id = eventId.trim();
  if (!id) throw new Error('Falta el evento');

  const draft = validateInvitationDraft(email, role);
  if (!draft.ok) {
    throw new Error(draft.code === 'invalid_email' ? 'Email inválido' : 'Rol inválido');
  }

  const { data, error } = await supabase
    .from(TABLE)
    .insert({ event_id: id, email: draft.email, role: draft.role })
    .select(`${COLUMNS},token`)
    .single();
  if (error) throw error;

  const row = data as InvitationRow;
  return { ...toPendingInvitation(row), token: String(row.token ?? '') };
}

/** Invitaciones pendientes (no aceptadas) de un evento propio. */
export async function listPendingInvitations(eventId: string): Promise<PendingInvitation[]> {
  const id = eventId.trim();
  if (!id) throw new Error('Falta el evento');

  const { data, error } = await supabase
    .from(TABLE)
    .select(COLUMNS)
    .eq('event_id', id)
    .is('accepted_at', null)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return ((data ?? []) as InvitationRow[]).map(toPendingInvitation);
}

/** Revoca (borra) una invitación pendiente del propio evento. */
export async function revokeEventInvitation(invitationId: string): Promise<void> {
  const id = invitationId.trim();
  if (!id) throw new Error('Falta la invitación');
  const { error } = await supabase.from(TABLE).delete().eq('id', id);
  if (error) throw error;
}

/** Enlace para compartir; el token también sirve suelto. */
export function invitationLink(token: string): string {
  return buildInviteLink(token);
}

/**
 * Acepta una invitación. Acepta el token suelto o el enlace completo. Un token
 * mal formado se responde como `not_found` sin tocar la red (no hay nada que
 * preguntar). Los errores de transporte se propagan.
 */
export async function acceptEventInvitation(tokenInput: string): Promise<AcceptOutcome> {
  const token = parseInviteToken(tokenInput);
  if (!token) return parseAcceptResult({ status: 'not_found' });

  const { data, error } = await supabase.rpc('accept_event_invitation', { p_token: token });
  if (error) throw error;
  return parseAcceptResult(data);
}
