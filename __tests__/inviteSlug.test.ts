import { generateInviteSlug, isValidInviteSlug } from '../src/lib/inviteSlug';

// El slug es la única credencial del RSVP público: debe ser aleatorio,
// inadivinable, URL-safe y único. Este test no toca React Native.
describe('invite slug (capability RSVP)', () => {
  test('genera 32 hex (128 bits) y URL-safe', () => {
    for (let i = 0; i < 200; i++) {
      const slug = generateInviteSlug();
      expect(slug).toMatch(/^[0-9a-f]{32}$/);
      expect(isValidInviteSlug(slug)).toBe(true);
    }
  });

  test('no repite en 5000 generaciones', () => {
    const slugs = new Set(Array.from({ length: 5000 }, () => generateInviteSlug()));
    expect(slugs.size).toBe(5000);
  });

  test('valida el mismo formato que el backend (8..64 URL-safe)', () => {
    expect(isValidInviteSlug('slug-a-1')).toBe(true);
    expect(isValidInviteSlug('a'.repeat(64))).toBe(true);
    expect(isValidInviteSlug('a'.repeat(7))).toBe(false);
    expect(isValidInviteSlug('a'.repeat(65))).toBe(false);
    expect(isValidInviteSlug('bad slug')).toBe(false);
    expect(isValidInviteSlug('ñandú-slug')).toBe(false);
    expect(isValidInviteSlug('')).toBe(false);
    expect(isValidInviteSlug(null)).toBe(false);
    expect(isValidInviteSlug(undefined)).toBe(false);
    expect(isValidInviteSlug(123)).toBe(false);
  });
});
