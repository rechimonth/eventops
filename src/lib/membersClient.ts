// Acceso a `event_members` desde la app (HITO 21).
//
// Es plano de control, no offline: estas operaciones requieren conexión y
// respetan las políticas de 0010 (el propietario gestiona; un colaborador solo
// puede salir). La validación de entrada vive en `members.ts`.

import {
  buildMemberPayload,
  parseMemberUserId,
  toEventMember,
  type EventMember,
  type MemberRow,
} from './members';
import { resolveMembersWithCache, type MembersFetchResult } from './membersCache';
import { supabase } from './supabase';
import type { MemberRole } from './team';

export type { MembersFetchResult } from './membersCache';

const TABLE = 'event_members';
const COLUMNS = 'event_id,user_id,role,created_at';

function assertMember(eventId: string, userId: string, role: unknown) {
  const result = buildMemberPayload(eventId, userId, role);
  if (!result.ok) throw new Error(result.error);
  return result.payload;
}

function assertIds(eventId: string, userId: string) {
  const id = eventId.trim();
  if (!id) throw new Error('Falta el evento');
  const parsed = parseMemberUserId(userId);
  if (!parsed) throw new Error('El ID de usuario no es un UUID válido');
  return { event_id: id, user_id: parsed };
}

export async function fetchEventMembers(eventId: string): Promise<EventMember[]> {
  const { data, error } = await supabase
    .from(TABLE)
    .select(COLUMNS)
    .eq('event_id', eventId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return ((data ?? []) as MemberRow[]).map(toEventMember);
}

/**
 * HITO 30: lectura tolerante a fallos de red. Delega en `resolveMembersWithCache`
 * (módulo puro, sin Supabase) para que la lógica se testee sin red.
 */
export function fetchEventMembersWithCache(eventId: string): Promise<MembersFetchResult> {
  return resolveMembersWithCache(eventId, fetchEventMembers);
}

export async function addEventMember(
  eventId: string,
  userId: string,
  role: MemberRole,
): Promise<void> {
  const payload = assertMember(eventId, userId, role);
  const { error } = await supabase.from(TABLE).insert(payload);
  if (error) throw error;
}

export async function setEventMemberRole(
  eventId: string,
  userId: string,
  role: MemberRole,
): Promise<void> {
  const payload = assertMember(eventId, userId, role);
  const { error } = await supabase
    .from(TABLE)
    .update({ role: payload.role })
    .eq('event_id', payload.event_id)
    .eq('user_id', payload.user_id);
  if (error) throw error;
}

export async function removeEventMember(eventId: string, userId: string): Promise<void> {
  const { event_id, user_id } = assertIds(eventId, userId);
  const { error } = await supabase
    .from(TABLE)
    .delete()
    .eq('event_id', event_id)
    .eq('user_id', user_id);
  if (error) throw error;
}

// HITO 31: el organizador invita por email. La resolución email -> user_id y la
// autorización (¿es el propietario?) viven en el backend con `service_role`;
// aquí solo se manda el JWT de la sesión.
const API = process.env.EXPO_PUBLIC_AI_API ?? '';

export async function inviteEventMemberByEmail(
  eventId: string,
  email: string,
  role: MemberRole,
): Promise<string> {
  if (!API) throw new Error('El backend no está configurado (EXPO_PUBLIC_AI_API)');
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Necesitás iniciar sesión para invitar');

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(`${API}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ eventId: eventId.trim(), email, role }),
      signal: ctrl.signal,
    });
    const body = (await r.json().catch(() => null)) as { ok?: boolean; userId?: string; error?: string } | null;
    if (!r.ok || !body?.ok) {
      throw new Error(body?.error ?? 'No se pudo completar la invitación');
    }
    return String(body.userId ?? '');
  } finally {
    clearTimeout(t);
  }
}
