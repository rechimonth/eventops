// HITO 33: lógica pura de invitaciones para personas sin cuenta.
//
// Se prueba el contrato con 0013 sin red: formato del token, enlace, validación
// del borrador y traducción de los estados del RPC. La aceptación real (RLS +
// comparación del email del JWT) se prueba en supabase/tests/rls_isolation.mjs.

import {
  acceptStatusMessage,
  buildInviteLink,
  INVITATION_TTL_DAYS,
  INVITE_LINK_BASE,
  INVITE_TOKEN_LENGTH,
  isInvitationExpired,
  isValidInviteToken,
  parseAcceptResult,
  parseInviteToken,
  validateInvitationDraft,
  type AcceptStatus,
} from '../src/lib/invitations';

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('tokens', () => {
  test('a 128-bit lowercase hex token is valid', () => {
    expect(TOKEN).toHaveLength(INVITE_TOKEN_LENGTH);
    expect(isValidInviteToken(TOKEN)).toBe(true);
  });

  test.each([
    ['short', 'a1b2c3'],
    ['too long', TOKEN + 'a'],
    ['uppercase', TOKEN.toUpperCase()],
    ['non-hex', 'z1b2c3d4e5f60718293a4b5c6d7e8f90'],
    ['uuid with dashes', 'a1b2c3d4-e5f6-0718-293a-4b5c6d7e8f90'],
    ['empty', ''],
    ['number', 12345],
    ['null', null],
  ])('rejects %s', (_label, value) => {
    expect(isValidInviteToken(value as unknown)).toBe(false);
  });
});

describe('parseInviteToken', () => {
  test('accepts the bare token', () => {
    expect(parseInviteToken(TOKEN)).toBe(TOKEN);
  });

  test('extracts the token from the app deep link', () => {
    expect(parseInviteToken(`${INVITE_LINK_BASE}/${TOKEN}`)).toBe(TOKEN);
    expect(parseInviteToken(`eventops://invite/${TOKEN}/`)).toBe(TOKEN);
  });

  test('extracts the token from an https link with query and hash', () => {
    expect(parseInviteToken(`https://eventops.app/invite/${TOKEN}?utm=x#top`)).toBe(TOKEN);
  });

  test('rejects links without a valid token', () => {
    expect(parseInviteToken('https://eventops.app/invite/')).toBeNull();
    expect(parseInviteToken('https://eventops.app/invite/nope')).toBeNull();
    expect(parseInviteToken('')).toBeNull();
    expect(parseInviteToken(undefined)).toBeNull();
  });
});

describe('buildInviteLink', () => {
  test('uses the app scheme by default', () => {
    expect(buildInviteLink(TOKEN)).toBe(`eventops://invite/${TOKEN}`);
  });

  test('respects a custom base and trims trailing slashes', () => {
    expect(buildInviteLink(TOKEN, 'https://eventops.app/invite/')).toBe(
      `https://eventops.app/invite/${TOKEN}`,
    );
  });

  test('refuses to build a link with an invalid token', () => {
    expect(() => buildInviteLink('short')).toThrow('Token de invitación inválido');
  });
});

describe('isInvitationExpired', () => {
  const now = Date.parse('2026-12-21T12:00:00.000Z');

  test('is false while the deadline is in the future', () => {
    expect(isInvitationExpired('2026-12-21T12:00:01.000Z', now)).toBe(false);
  });

  test('is true exactly at the deadline and after it', () => {
    expect(isInvitationExpired('2026-12-21T12:00:00.000Z', now)).toBe(true);
    expect(isInvitationExpired('2026-12-20T12:00:00.000Z', now)).toBe(true);
  });

  test('treats an unparseable date as expired', () => {
    expect(isInvitationExpired('not-a-date', now)).toBe(true);
  });
});

describe('validateInvitationDraft', () => {
  test('normalizes the email and keeps a valid role', () => {
    expect(validateInvitationDraft('  Ana.Perez@Example.COM ', 'manager')).toEqual({
      ok: true,
      email: 'ana.perez@example.com',
      role: 'manager',
    });
  });

  test('rejects an invalid email', () => {
    expect(validateInvitationDraft('nope', 'staff')).toEqual({ ok: false, code: 'invalid_email' });
  });

  test('rejects an unknown role', () => {
    expect(validateInvitationDraft('ana@example.com', 'owner')).toEqual({
      ok: false,
      code: 'invalid_role',
    });
  });
});

describe('parseAcceptResult', () => {
  test('accepted is a success with event and role', () => {
    const out = parseAcceptResult({
      status: 'accepted',
      event_id: 'evt-1',
      role: 'manager',
    });
    expect(out).toMatchObject({ ok: true, status: 'accepted', eventId: 'evt-1', role: 'manager' });
    expect(out.message).toBe(acceptStatusMessage('accepted'));
  });

  test('already_owner is a success without inventing an event', () => {
    const out = parseAcceptResult({ status: 'already_owner' });
    expect(out).toMatchObject({ ok: true, status: 'already_owner', eventId: undefined });
  });

  test.each(['already_used', 'email_mismatch', 'expired', 'not_found', 'unauthenticated'])(
    '%s is a failure with its own message',
    (status) => {
      const out = parseAcceptResult({ status });
      expect(out.ok).toBe(false);
      expect(out.status).toBe(status);
      expect(out.message).toBe(acceptStatusMessage(status as AcceptStatus));
    },
  );

  test('an unknown status never becomes a success', () => {
    const out = parseAcceptResult({ status: 'something_new' });
    expect(out).toMatchObject({ ok: false, status: 'unknown' });
  });

  test('malformed payloads become unknown, not success', () => {
    expect(parseAcceptResult(null).status).toBe('unknown');
    expect(parseAcceptResult('accepted').status).toBe('unknown');
    expect(parseAcceptResult({}).status).toBe('unknown');
  });

  test('an invalid role is dropped instead of trusted', () => {
    expect(parseAcceptResult({ status: 'accepted', role: 'owner' }).role).toBeUndefined();
  });
});

describe('acceptStatusMessage', () => {
  test('every status has a non-empty, distinct message', () => {
    const statuses = [
      'accepted',
      'already_owner',
      'already_used',
      'email_mismatch',
      'expired',
      'not_found',
      'unauthenticated',
      'unknown',
    ] as const;
    const messages = statuses.map(acceptStatusMessage);
    expect(messages.every((m) => m.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(statuses.length);
  });

  test('the TTL matches the database default (14 days)', () => {
    expect(INVITATION_TTL_DAYS).toBe(14);
  });
});
