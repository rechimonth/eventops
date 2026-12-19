import {
  buildMemberPayload,
  canRemoveMember,
  isSelf,
  memberRoleLabel,
  parseMemberUserId,
  shortUserId,
  sortMembers,
  toEventMember,
  type EventMember,
} from '../src/lib/members';
import { isUuid } from '../src/lib/uuid';

// Lógica pura de colaboradores (HITO 21). No toca Supabase: valida la entrada del
// organizador y el orden/etiquetado de la plantilla. Las políticas de
// `event_members` ya están cubiertas por supabase/tests/rls_isolation.mjs.

const EVENT = '11111111-1111-4111-8111-111111111111';
const UPPER = '3F2504E0-4F89-41D3-9A0C-0305E82C3301';
const LOWER = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER = '00000000-0000-4000-8000-000000000002';

describe('isUuid', () => {
  test('acepta UUID canónicos sin distinguir mayúsculas', () => {
    expect(isUuid(UPPER)).toBe(true);
    expect(isUuid(LOWER)).toBe(true);
    expect(isUuid(`  ${LOWER}  `)).toBe(true);
  });

  test('rechaza formatos inválidos', () => {
    expect(isUuid('')).toBe(false);
    expect(isUuid('no-es-uuid')).toBe(false);
    expect(isUuid('3f2504e04f8941d39a0c0305e82c3301')).toBe(false);
    expect(isUuid('3f2504e0-4f89-41d3-9a0c-0305e82c330z')).toBe(false);
    expect(isUuid(123)).toBe(false);
    expect(isUuid(null)).toBe(false);
  });
});

describe('parseMemberUserId', () => {
  test('normaliza a minúsculas y recorta espacios', () => {
    expect(parseMemberUserId(`  ${UPPER} `)).toBe(LOWER);
  });

  test('devuelve null si no es un UUID', () => {
    expect(parseMemberUserId('')).toBeNull();
    expect(parseMemberUserId('usuario@ejemplo.com')).toBeNull();
  });
});

describe('buildMemberPayload', () => {
  test('construye el payload snake_case con el id normalizado', () => {
    expect(buildMemberPayload(EVENT, UPPER, 'manager')).toEqual({
      ok: true,
      payload: { event_id: EVENT, user_id: LOWER, role: 'manager' },
    });
  });

  test('rechaza evento vacío', () => {
    const result = buildMemberPayload('  ', LOWER, 'staff');
    expect(result).toEqual({ ok: false, error: 'Falta el evento' });
  });

  test('rechaza un id que no es UUID', () => {
    const result = buildMemberPayload(EVENT, 'abc', 'staff');
    expect(result).toEqual({ ok: false, error: 'El ID de usuario no es un UUID válido' });
  });

  test('rechaza roles que no son de membresía', () => {
    for (const role of ['owner', 'admin', '', null, undefined]) {
      expect(buildMemberPayload(EVENT, LOWER, role)).toEqual({
        ok: false,
        error: 'Rol inválido',
      });
    }
  });
});

describe('toEventMember', () => {
  test('mapea la fila de PostgREST', () => {
    expect(
      toEventMember({ event_id: EVENT, user_id: LOWER, role: 'staff', created_at: '2026-01-01' }),
    ).toEqual({ eventId: EVENT, userId: LOWER, role: 'staff', createdAt: '2026-01-01' });
  });

  test('falla ante un rol desconocido en la base', () => {
    expect(() =>
      toEventMember({ event_id: EVENT, user_id: LOWER, role: 'owner' }),
    ).toThrow('Rol de miembro inválido: owner');
  });
});

describe('sortMembers', () => {
  test('pone gestores antes que staff y desempata por userId', () => {
    const members: EventMember[] = [
      { eventId: EVENT, userId: OTHER, role: 'staff' },
      { eventId: EVENT, userId: OTHER, role: 'manager' },
      { eventId: EVENT, userId: LOWER, role: 'staff' },
      { eventId: EVENT, userId: LOWER, role: 'manager' },
    ];
    expect(sortMembers(members).map((m) => `${m.role}:${m.userId}`)).toEqual([
      `manager:${OTHER}`,
      `manager:${LOWER}`,
      `staff:${OTHER}`,
      `staff:${LOWER}`,
    ]);
    // No muta la entrada.
    expect(members[0].role).toBe('staff');
  });
});

describe('permisos de la plantilla', () => {
  const member: EventMember = { eventId: EVENT, userId: LOWER, role: 'staff' };

  test('isSelf compara contra el usuario actual', () => {
    expect(isSelf(member, LOWER)).toBe(true);
    expect(isSelf(member, OTHER)).toBe(false);
    expect(isSelf(member, null)).toBe(false);
  });

  test('el owner quita a cualquiera; un colaborador solo a sí mismo', () => {
    expect(canRemoveMember(true, false)).toBe(true);
    expect(canRemoveMember(true, true)).toBe(true);
    expect(canRemoveMember(false, true)).toBe(true);
    expect(canRemoveMember(false, false)).toBe(false);
  });

  test('etiquetas y nombre corto', () => {
    expect(memberRoleLabel('manager')).toBe('Gestor');
    expect(memberRoleLabel('staff')).toBe('Staff (solo lectura)');
    expect(shortUserId(LOWER)).toBe('3f2504e0…');
    expect(shortUserId('short')).toBe('short');
  });
});
