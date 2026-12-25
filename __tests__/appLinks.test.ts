// HITO 66: Universal/App Links.
//
// El enlace que comparte el organizador es web (`<base>/<slug>`). Para que abra
// la app, la ruta tiene que traducirse a `/rsvp/<slug>`; si la traducción es
// laxa, cualquier URL ajena cae en la pantalla de RSVP con un slug inventado, y
// si es demasiado estricta el enlace abre la app y no muestra nada. Estos tests
// fijan la frontera en los dos sentidos.

import {
  APP_LINK_SCHEME,
  INCOMING_INVITE_TEXT,
  INVITE_ROUTE,
  inviteRouteForSlug,
  isPublicInvitePath,
  parseInviteBase,
  resolveIncomingInvite,
} from '../src/live/appLinks';
import { INVITE_BASE_ENV } from '../src/live/inviteShare';

const BASE = 'https://mi-boda.eventops.app/invitado';
const SLUG = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('parseInviteBase', () => {
  test('acepta una base https con ruta y devuelve host y prefijo', () => {
    expect(parseInviteBase(BASE)).toEqual({ ok: true, host: 'mi-boda.eventops.app', pathPrefix: '/invitado' });
  });

  test('acepta una base raíz', () => {
    expect(parseInviteBase('https://mi-boda.eventops.app')).toEqual({
      ok: true,
      host: 'mi-boda.eventops.app',
      pathPrefix: '',
    });
  });

  test('normaliza un segmento relativo en vez de propagarlo', () => {
    // `new URL` resuelve `..`: el prefijo que llega al entitlement ya es limpio.
    expect(parseInviteBase('https://mi-boda.eventops.app/a/../b')).toEqual({
      ok: true,
      host: 'mi-boda.eventops.app',
      pathPrefix: '/b',
    });
  });

  test('normaliza barras finales y mayúsculas del host', () => {
    expect(parseInviteBase('https://Mi-Boda.EventOps.App/invitado///')).toEqual({
      ok: true,
      host: 'mi-boda.eventops.app',
      pathPrefix: '/invitado',
    });
  });

  test.each([
    ['vacío', ''],
    ['sólo espacios', '   '],
    ['undefined', undefined],
    ['null', null],
    ['número', 42],
  ])('sin base (%s) devuelve missing', (_label, value) => {
    expect(parseInviteBase(value)).toEqual({ ok: false, code: 'missing' });
  });

  test.each([
    ['http', 'http://mi-boda.eventops.app/invitado'],
    ['http en localhost', 'http://localhost:3000/invitado'],
    ['https en localhost', 'https://localhost/invitado'],
    ['https en IP', 'https://127.0.0.1/invitado'],
    ['sin punto en el host', 'https://eventops/invitado'],
    ['con puerto', 'https://mi-boda.eventops.app:8443/invitado'],
    ['con query', 'https://mi-boda.eventops.app/invitado?x=1'],
    ['con hash', 'https://mi-boda.eventops.app/invitado#top'],
    ['con credenciales', 'https://user:pass@mi-boda.eventops.app/invitado'],
    ['comodín en la ruta', 'https://mi-boda.eventops.app/inv*'],
    ['comodín en el host', 'https://*.eventops.app/invitado'],
    ['no es una URL', 'mi-boda.eventops.app/invitado'],
    ['esquema raro', 'ftp://mi-boda.eventops.app/invitado'],
  ])('rechaza una base insegura (%s)', (_label, value) => {
    expect(parseInviteBase(value)).toEqual({ ok: false, code: 'unsafe' });
  });

  test('la variable de entorno es la misma que usa el enlace compartido', () => {
    expect(INVITE_BASE_ENV).toBe('EXPO_PUBLIC_INVITE_BASE_URL');
  });
});

describe('inviteRouteForSlug', () => {
  test('arma la ruta interna con el slug escapado', () => {
    expect(INVITE_ROUTE).toBe('/rsvp');
    expect(inviteRouteForSlug(SLUG)).toBe(`/rsvp/${SLUG}`);
  });

  test('escapa un slug válido con caracteres reservados', () => {
    expect(inviteRouteForSlug('abc_DEF-123')).toBe('/rsvp/abc_DEF-123');
  });

  test.each([[''], ['ab'], ['abc/def'], ['abc def'], [null], [undefined], [123]])(
    'no inventa una ruta para un slug inválido (%p)',
    (slug) => {
      expect(inviteRouteForSlug(slug)).toBeNull();
    },
  );
});

describe('resolveIncomingInvite — enlaces https (app link)', () => {
  test('traduce <base>/<slug> al slug', () => {
    expect(resolveIncomingInvite({ url: `${BASE}/${SLUG}`, base: BASE })).toEqual({
      ok: true,
      slug: SLUG,
      source: 'app_link',
    });
  });

  test('acepta la URL con query de campaña y barra final', () => {
    expect(resolveIncomingInvite({ url: `${BASE}/${SLUG}/?utm_source=whatsapp`, base: BASE })).toEqual({
      ok: true,
      slug: SLUG,
      source: 'app_link',
    });
  });

  test('funciona con una base raíz', () => {
    expect(resolveIncomingInvite({ url: `https://mi-boda.eventops.app/${SLUG}`, base: 'https://mi-boda.eventops.app' })).toEqual({
      ok: true,
      slug: SLUG,
      source: 'app_link',
    });
  });

  test('ignora el esquema en mayúsculas', () => {
    expect(resolveIncomingInvite({ url: `HTTPS://mi-boda.eventops.app/invitado/${SLUG}`, base: BASE }).ok).toBe(true);
  });

  test('sin base configurada no adivina: unconfigured', () => {
    expect(resolveIncomingInvite({ url: `${BASE}/${SLUG}`, base: '' })).toEqual({
      ok: false,
      reason: 'unconfigured',
    });
  });

  test('con base inválida tampoco adivina: unconfigured', () => {
    expect(resolveIncomingInvite({ url: `${BASE}/${SLUG}`, base: 'http://localhost:3000/invitado' })).toEqual({
      ok: false,
      reason: 'unconfigured',
    });
  });

  test('otro host no es una invitación', () => {
    expect(resolveIncomingInvite({ url: `https://otro.app/invitado/${SLUG}`, base: BASE })).toEqual({
      ok: false,
      reason: 'not_an_invite',
    });
  });

  test('un prefijo distinto no es una invitación', () => {
    expect(resolveIncomingInvite({ url: `https://mi-boda.eventops.app/otra/${SLUG}`, base: BASE })).toEqual({
      ok: false,
      reason: 'not_an_invite',
    });
  });

  test('un segmento de más no es una invitación', () => {
    expect(resolveIncomingInvite({ url: `${BASE}/${SLUG}/extra`, base: BASE })).toEqual({
      ok: false,
      reason: 'not_an_invite',
    });
  });

  test('la raíz de la base no es una invitación', () => {
    expect(resolveIncomingInvite({ url: 'https://mi-boda.eventops.app/invitado', base: BASE })).toEqual({
      ok: false,
      reason: 'not_an_invite',
    });
  });

  test('un slug demasiado corto es invalid_slug, no not_an_invite', () => {
    expect(resolveIncomingInvite({ url: `${BASE}/ab`, base: BASE })).toEqual({
      ok: false,
      reason: 'invalid_slug',
    });
  });

  test('un slug escapado con %2F no se acepta', () => {
    expect(resolveIncomingInvite({ url: `${BASE}/abc%2Fdef`, base: BASE })).toEqual({
      ok: false,
      reason: 'invalid_slug',
    });
  });

  test('un escapado de porcentaje roto es malformed', () => {
    expect(resolveIncomingInvite({ url: `${BASE}/%E0%A4%A`, base: BASE })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});

describe('resolveIncomingInvite — deep link y paths', () => {
  test('eventops://rsvp/<slug> es un deep link', () => {
    expect(resolveIncomingInvite({ url: `eventops://rsvp/${SLUG}` })).toEqual({
      ok: true,
      slug: SLUG,
      source: 'deep_link',
    });
  });

  test('el esquema propio sin slug válido es invalid_slug', () => {
    expect(resolveIncomingInvite({ url: 'eventops://rsvp/ab' })).toEqual({ ok: false, reason: 'invalid_slug' });
  });

  test('el esquema propio con otra ruta no es una invitación', () => {
    expect(resolveIncomingInvite({ url: `eventops://otra/${SLUG}` })).toEqual({
      ok: false,
      reason: 'not_an_invite',
    });
  });

  test('otro esquema no se interpreta', () => {
    expect(resolveIncomingInvite({ url: `whatsapp://send/${SLUG}` })).toEqual({
      ok: false,
      reason: 'not_an_invite',
    });
  });

  test('un path suelto /rsvp/<slug> también se acepta', () => {
    expect(resolveIncomingInvite({ url: `/rsvp/${SLUG}` })).toEqual({ ok: true, slug: SLUG, source: 'deep_link' });
  });

  test('un path suelto con la forma de la landing usa la base configurada', () => {
    expect(resolveIncomingInvite({ url: `/invitado/${SLUG}`, base: BASE })).toEqual({
      ok: true,
      slug: SLUG,
      source: 'app_link',
    });
  });

  test('sin base, un path suelto de landing no se adivina', () => {
    expect(resolveIncomingInvite({ url: `/invitado/${SLUG}` })).toEqual({ ok: false, reason: 'not_an_invite' });
  });

  test('sin base, un slug suelto no se adivina', () => {
    expect(resolveIncomingInvite({ url: `/${SLUG}` })).toEqual({ ok: false, reason: 'not_an_invite' });
  });

  test.each([['/'], [''], [undefined], [null], [123]])('un path vacío (%p) no es una invitación', (url) => {
    expect(resolveIncomingInvite({ url })).toEqual({ ok: false, reason: 'not_an_invite' });
  });

  test('un path con segmento de más no es una invitación', () => {
    expect(resolveIncomingInvite({ url: `/invitado/${SLUG}/x`, base: BASE })).toEqual({
      ok: false,
      reason: 'not_an_invite',
    });
  });
});

describe('isPublicInvitePath (guard de sesión)', () => {
  test('deja pasar un app link de invitación', () => {
    expect(isPublicInvitePath(['invitado', SLUG], BASE)).toBe(true);
  });

  test('deja pasar el deep link propio', () => {
    expect(isPublicInvitePath(['rsvp', SLUG], BASE)).toBe(true);
  });

  test('una ruta cualquiera sigue yendo a login', () => {
    expect(isPublicInvitePath(['otra', SLUG], BASE)).toBe(false);
    expect(isPublicInvitePath(['dashboard'], BASE)).toBe(false);
    expect(isPublicInvitePath([], BASE)).toBe(false);
    expect(isPublicInvitePath(undefined, BASE)).toBe(false);
  });

  test('sin base configurada no abre la app a un path suelto', () => {
    expect(isPublicInvitePath(['invitado', SLUG], undefined)).toBe(false);
    expect(isPublicInvitePath([SLUG], undefined)).toBe(false);
  });

  test('un slug inválido no pasa el guard', () => {
    expect(isPublicInvitePath(['invitado', 'ab'], BASE)).toBe(false);
  });
});

describe('mensajes para el usuario', () => {
  test('cada motivo tiene un texto propio, sin undefined ni null', () => {
    const reasons = ['unconfigured', 'not_an_invite', 'invalid_slug', 'malformed'] as const;
    const texts = reasons.map((r) => INCOMING_INVITE_TEXT[r]);
    expect(new Set(texts).size).toBe(reasons.length);
    for (const text of texts) {
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toMatch(/undefined|null/);
    }
  });

  test('el esquema propio declarado es el de app.json', () => {
    expect(APP_LINK_SCHEME).toBe('eventops');
  });
});
