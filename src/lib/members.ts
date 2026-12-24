// Colaboradores por evento (HITO 21).
//
// `event_members` es plano de control: no se sincroniza con WatermelonDB. Este
// módulo es puro (sin Supabase ni React) para validar la entrada del organizador
// y ordenar la plantilla; el acceso a la red vive en `membersClient.ts`.
//
// Refleja 0010_event_members.sql:
//   * solo existen los roles de membresía `manager` y `staff`;
//   * el `user_id` es un UUID de Supabase Auth;
//   * el propietario no puede figurar como miembro de su propio evento.

import { isMemberRole, type MemberRole } from './team';
import { isUuid } from './uuid';

export interface EventMember {
  eventId: string;
  userId: string;
  role: MemberRole;
  createdAt?: string;
}

/** Fila cruda de `event_members` tal como la devuelve PostgREST. */
export interface MemberRow {
  event_id: string;
  user_id: string;
  role: string;
  created_at?: string;
}

export interface MemberPayload {
  event_id: string;
  user_id: string;
  role: MemberRole;
}

export type MemberValidation =
  | { ok: true; payload: MemberPayload }
  | { ok: false; error: string };

const ROLE_LABELS: Record<MemberRole, string> = {
  manager: 'Gestor',
  staff: 'Staff (solo lectura)',
};

export function memberRoleLabel(role: MemberRole): string {
  return ROLE_LABELS[role];
}

/**
 * Normaliza y valida el UUID que escribe el organizador. Devuelve `null` si no
 * es un UUID canónico. Se normaliza a minúsculas para comparar contra `auth.uid()`.
 */
export function parseMemberUserId(value: string): string | null {
  const trimmed = value.trim();
  return isUuid(trimmed) ? trimmed.toLowerCase() : null;
}

/** Valida la entrada completa de alta/edición y construye el payload snake_case. */
export function buildMemberPayload(
  eventId: string,
  rawUserId: string,
  role: unknown,
): MemberValidation {
  const id = eventId.trim();
  if (!id) return { ok: false, error: 'Falta el evento' };

  const userId = parseMemberUserId(rawUserId);
  if (!userId) return { ok: false, error: 'El ID de usuario no es un UUID válido' };

  if (!isMemberRole(role)) return { ok: false, error: 'Rol inválido' };

  return { ok: true, payload: { event_id: id, user_id: userId, role } };
}

/** Convierte una fila de PostgREST; falla si el rol no es de membresía. */
export function toEventMember(row: MemberRow): EventMember {
  if (!isMemberRole(row.role)) {
    throw new Error(`Rol de miembro inválido: ${row.role}`);
  }
  return {
    eventId: row.event_id,
    userId: row.user_id,
    role: row.role,
    createdAt: row.created_at,
  };
}

const ROLE_RANK: Record<MemberRole, number> = { manager: 0, staff: 1 };

/** Gestores primero; desempate estable por `userId` (no depende del reloj). */
export function sortMembers(members: EventMember[]): EventMember[] {
  return [...members].sort((a, b) => {
    const byRole = ROLE_RANK[a.role] - ROLE_RANK[b.role];
    return byRole !== 0 ? byRole : a.userId.localeCompare(b.userId);
  });
}

export function isSelf(member: EventMember, userId: string | null | undefined): boolean {
  return !!userId && member.userId === userId;
}

/**
 * El propietario puede quitar a cualquiera; un colaborador solo a sí mismo
 * (política `event_members_leave`). El propietario nunca es una fila de la
 * plantilla, así que no puede "quitarse".
 */
export function canRemoveMember(isOwner: boolean, self: boolean): boolean {
  return isOwner || self;
}

/** Etiqueta corta y estable para la lista (no exponemos el UUID completo). */
export function shortUserId(userId: string): string {
  return userId.length > 12 ? `${userId.slice(0, 8)}…` : userId;
}
