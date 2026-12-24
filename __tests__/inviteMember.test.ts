// HITO 31: invitación por email. La orquestación recibe sus dependencias
// inyectadas (`InviteDeps`), que son exactamente el borde de I/O (Postgres +
// Admin API). Los tests usan dobles para ese borde y verifican la lógica real de
// autorización y el orden de las comprobaciones.

import {
  inviteMemberByEmail,
  inviteMessage,
  MAX_EMAIL_LENGTH,
  normalizeEmail,
  type InviteDeps,
} from '../src/lib/inviteMember';

const EVENT = '11111111-1111-4111-8111-111111111111';
const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INVITEE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STRANGER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

type Calls = { owner: number; lookup: number; member: number; add: number };

function makeDeps(overrides: Partial<InviteDeps> = {}) {
  const calls: Calls = { owner: 0, lookup: 0, member: 0, add: 0 };
  const added: Array<{ eventId: string; userId: string; role: string }> = [];
  const deps: InviteDeps = {
    getEventOwner: async (eventId) => {
      calls.owner++;
      return eventId === EVENT ? OWNER : null;
    },
    lookupUserIdByEmail: async () => {
      calls.lookup++;
      return INVITEE;
    },
    isMember: async () => {
      calls.member++;
      return false;
    },
    addMember: async (eventId, userId, role) => {
      calls.add++;
      added.push({ eventId, userId, role });
    },
    ...overrides,
  };
  return { deps, calls, added };
}

function input(overrides: Partial<{ eventId: string; email: string; role: unknown; callerId: string }> = {}) {
  return { eventId: EVENT, email: 'Ana@Example.COM', role: 'staff', callerId: OWNER, ...overrides };
}

describe('normalizeEmail', () => {
  it('recorta y pasa a minúsculas', () => {
    expect(normalizeEmail('  Ana@Example.COM ')).toBe('ana@example.com');
  });

  it('rechaza valores que no son emails plausibles', () => {
    expect(normalizeEmail('')).toBeNull();
    expect(normalizeEmail('   ')).toBeNull();
    expect(normalizeEmail('sin-arroba.com')).toBeNull();
    expect(normalizeEmail('sin@punto')).toBeNull();
    expect(normalizeEmail('a b@example.com')).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
    expect(normalizeEmail(42)).toBeNull();
    expect(normalizeEmail(`${'a'.repeat(MAX_EMAIL_LENGTH)}@x.com`)).toBeNull();
  });
});

describe('inviteMemberByEmail — validación', () => {
  it('rechaza entradas inválidas sin tocar ninguna dependencia', async () => {
    const { deps, calls } = makeDeps();
    for (const bad of [
      input({ email: 'no-es-email' }),
      input({ role: 'owner' }),
      input({ role: undefined }),
      input({ eventId: '   ' }),
      input({ callerId: '' }),
    ]) {
      const r = await inviteMemberByEmail(deps, bad);
      expect(r).toMatchObject({ ok: false, code: 'invalid_input' });
    }
    expect(calls).toEqual({ owner: 0, lookup: 0, member: 0, add: 0 });
  });
});

describe('inviteMemberByEmail — autorización', () => {
  it('rechaza a quien no es el propietario', async () => {
    const { deps } = makeDeps();
    const r = await inviteMemberByEmail(deps, input({ callerId: STRANGER }));
    expect(r).toMatchObject({ ok: false, code: 'not_owner' });
  });

  it('un evento inexistente y un evento ajeno dan la MISMA respuesta', async () => {
    const { deps } = makeDeps();
    const missing = await inviteMemberByEmail(deps, input({ eventId: '99999999-9999-4999-8999-999999999999' }));
    const foreign = await inviteMemberByEmail(deps, input({ callerId: STRANGER }));
    expect(missing).toEqual(foreign);
  });

  it('NO consulta el directorio si el llamante no es propietario (sin enumeración de emails)', async () => {
    const { deps, calls } = makeDeps();
    await inviteMemberByEmail(deps, input({ callerId: STRANGER }));
    expect(calls.lookup).toBe(0);
    expect(calls.add).toBe(0);
  });
});

describe('inviteMemberByEmail — resolución del invitado', () => {
  it('email sin cuenta -> not_found', async () => {
    const { deps } = makeDeps({ lookupUserIdByEmail: async () => null });
    const r = await inviteMemberByEmail(deps, input());
    expect(r).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('el propietario no puede invitarse a sí mismo', async () => {
    const { deps, calls } = makeDeps({ lookupUserIdByEmail: async () => OWNER });
    const r = await inviteMemberByEmail(deps, input());
    expect(r).toMatchObject({ ok: false, code: 'self' });
    expect(calls.add).toBe(0);
  });

  it('un miembro existente -> already_member, sin insertar', async () => {
    const { deps, calls } = makeDeps({ isMember: async () => true });
    const r = await inviteMemberByEmail(deps, input());
    expect(r).toMatchObject({ ok: false, code: 'already_member' });
    expect(calls.add).toBe(0);
  });

  it('normaliza el email antes de consultar el directorio', async () => {
    const seen: string[] = [];
    const { deps } = makeDeps({
      lookupUserIdByEmail: async (email) => {
        seen.push(email);
        return INVITEE;
      },
    });
    await inviteMemberByEmail(deps, input({ email: '  Ana@Example.COM ' }));
    expect(seen).toEqual(['ana@example.com']);
  });
});

describe('inviteMemberByEmail — camino feliz y errores de infraestructura', () => {
  it('crea la membresía con el rol pedido', async () => {
    const { deps, added } = makeDeps();
    const r = await inviteMemberByEmail(deps, input({ role: 'manager' }));
    expect(r).toEqual({ ok: true, userId: INVITEE });
    expect(added).toEqual([{ eventId: EVENT, userId: INVITEE, role: 'manager' }]);
  });

  it('un fallo del directorio se reporta como error, no como not_found', async () => {
    const { deps } = makeDeps({
      lookupUserIdByEmail: async () => {
        throw new Error('network');
      },
    });
    const r = await inviteMemberByEmail(deps, input());
    expect(r).toMatchObject({ ok: false, code: 'error' });
  });

  it('un fallo al insertar se reporta como error', async () => {
    const { deps } = makeDeps({
      addMember: async () => {
        throw new Error('rls');
      },
    });
    const r = await inviteMemberByEmail(deps, input());
    expect(r).toMatchObject({ ok: false, code: 'error' });
  });

  it('cada código tiene un mensaje en español no vacío', () => {
    for (const code of ['invalid_input', 'not_owner', 'self', 'not_found', 'already_member', 'error'] as const) {
      expect(inviteMessage(code).length).toBeGreaterThan(0);
    }
  });
});
