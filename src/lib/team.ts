// Modelo de roles por evento (HITO 20).
//
// Refleja exactamente lo que imponen las políticas de 0010_event_members.sql:
//   * owner   -> implícito en `events.owner_id`; control total.
//   * manager -> lee y escribe los datos operativos; no edita el evento raíz ni
//                la plantilla.
//   * staff   -> solo lectura.
//
// Se mantiene como módulo puro para que la UI pueda deshabilitar acciones sin
// duplicar la lógica ni depender de la base de datos.

export type MemberRole = 'manager' | 'staff';
export type EventRole = 'owner' | MemberRole;

export const MEMBER_ROLES: readonly MemberRole[] = ['manager', 'staff'];

export function isMemberRole(value: unknown): value is MemberRole {
  return value === 'manager' || value === 'staff';
}

export function isEventRole(value: unknown): value is EventRole {
  return value === 'owner' || isMemberRole(value);
}

/** Cualquier rol del evento puede leerlo a él y a sus datos. */
export function canReadEvent(role: EventRole | null | undefined): boolean {
  return isEventRole(role);
}

/** Solo owner y manager escriben guests/providers/budget/timeline. */
export function canWriteEventData(role: EventRole | null | undefined): boolean {
  return role === 'owner' || role === 'manager';
}

/** Editar el evento raíz, borrarlo y gestionar la plantilla es solo del owner. */
export function canManageEvent(role: EventRole | null | undefined): boolean {
  return role === 'owner';
}

/** Un colaborador puede abandonar el evento por sí mismo. */
export function canLeaveEvent(role: EventRole | null | undefined): boolean {
  return role === 'manager' || role === 'staff';
}
