import {
  canLeaveEvent,
  canManageEvent,
  canReadEvent,
  canWriteEventData,
  isEventRole,
  isMemberRole,
  MEMBER_ROLES,
} from '../src/lib/team';

// El modelo de roles debe coincidir con 0010_event_members.sql: owner controla,
// manager escribe datos operativos y staff solo lee. Este test no toca la BD.
describe('event roles (HITO 20)', () => {
  test('solo manager y staff son roles de membresía', () => {
    expect(MEMBER_ROLES).toEqual(['manager', 'staff']);
    expect(isMemberRole('manager')).toBe(true);
    expect(isMemberRole('staff')).toBe(true);
    expect(isMemberRole('owner')).toBe(false);
    expect(isMemberRole('admin')).toBe(false);
    expect(isMemberRole(null)).toBe(false);
  });

  test('owner es un rol válido pero no de membresía', () => {
    expect(isEventRole('owner')).toBe(true);
    expect(isEventRole('manager')).toBe(true);
    expect(isEventRole('staff')).toBe(true);
    expect(isEventRole('viewer')).toBe(false);
    expect(isEventRole(undefined)).toBe(false);
  });

  test('cualquier rol lee el evento; sin rol no', () => {
    expect(canReadEvent('owner')).toBe(true);
    expect(canReadEvent('manager')).toBe(true);
    expect(canReadEvent('staff')).toBe(true);
    expect(canReadEvent(null)).toBe(false);
    expect(canReadEvent(undefined)).toBe(false);
  });

  test('solo owner y manager escriben datos operativos', () => {
    expect(canWriteEventData('owner')).toBe(true);
    expect(canWriteEventData('manager')).toBe(true);
    expect(canWriteEventData('staff')).toBe(false);
    expect(canWriteEventData(null)).toBe(false);
  });

  test('editar el evento y la plantilla es exclusivo del owner', () => {
    expect(canManageEvent('owner')).toBe(true);
    expect(canManageEvent('manager')).toBe(false);
    expect(canManageEvent('staff')).toBe(false);
    expect(canManageEvent(null)).toBe(false);
  });

  test('solo los colaboradores pueden abandonar el evento', () => {
    expect(canLeaveEvent('manager')).toBe(true);
    expect(canLeaveEvent('staff')).toBe(true);
    expect(canLeaveEvent('owner')).toBe(false);
    expect(canLeaveEvent(null)).toBe(false);
  });
});
