// HITO 66: el host del enlace vive en el entorno, no en `app.json`. Lo traduce
// `plugins/withInviteAppLinks.js` a las declaraciones nativas (iOS
// associatedDomains, Android intent-filter verificado). Ese plugin se carga como
// JS plano, así que su parseo está duplicado: acá se exige que ambas
// implementaciones coincidan caso por caso y que el build falle ante una base
// inválida en vez de publicar un entitlement que nunca verifica.

import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const plugin = require(path.join(ROOT, 'plugins/withInviteAppLinks.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseInviteBase } = require(path.join(ROOT, 'src/live/appLinks.ts'));

const ENV_KEY = 'EXPO_PUBLIC_INVITE_BASE_URL';
const BASE = 'https://mi-boda.eventops.app/invitado';

const PARITY_CASES: unknown[] = [
  BASE,
  'https://mi-boda.eventops.app',
  'https://Mi-Boda.EventOps.App/invitado///',
  '',
  '   ',
  undefined,
  null,
  42,
  'http://mi-boda.eventops.app/invitado',
  'http://localhost:3000/invitado',
  'https://localhost/invitado',
  'https://127.0.0.1/invitado',
  'https://eventops/invitado',
  'https://mi-boda.eventops.app:8443/invitado',
  'https://mi-boda.eventops.app/invitado?x=1',
  'https://mi-boda.eventops.app/invitado#top',
  'https://user:pass@mi-boda.eventops.app/invitado',
  'https://mi-boda.eventops.app/inv*',
  'https://*.eventops.app/invitado',
  'https://mi_boda.eventops.app/invitado',
  'mi-boda.eventops.app/invitado',
  'ftp://mi-boda.eventops.app/invitado',
];

const baseConfig = () => ({
  name: 'EventOps',
  slug: 'eventops',
  scheme: 'eventops',
  ios: { infoPlist: { UIBackgroundModes: ['fetch'] } },
  android: { package: 'com.eventops.app', permissions: ['READ_CONTACTS'] },
});

describe('plugin: paridad con el parseo de la app', () => {
  test.each(PARITY_CASES.map((c) => [JSON.stringify(c) ?? 'undefined', c]))(
    'misma decisión para %s',
    (_label, value) => {
      expect(plugin.parseInviteBase(value)).toEqual(parseInviteBase(value));
    },
  );
});

describe('plugin: declaraciones nativas', () => {
  // `babel-preset-expo` sustituye `process.env.EXPO_PUBLIC_*` en build time, así
  // que mutar `process.env` en un test no cambia lo que lee el plugin: se prueba
  // `applyAppLinks` con la base explícita y el wrapper por inspección.
  const apply = (raw: unknown) => plugin.applyAppLinks(baseConfig(), raw);

  test('sin base no toca la configuración (no inventa un host)', () => {
    const config = baseConfig();
    expect(apply(undefined)).toEqual(config);
    expect(apply('')).toEqual(config);
    expect(apply('   ')).toEqual(config);
  });

  test('con base válida declara associatedDomains e intent-filter verificado', () => {
    const out = apply(BASE);
    expect(out.ios.associatedDomains).toEqual(['applinks:mi-boda.eventops.app']);
    expect(out.ios.bundleIdentifier).toBe('com.eventops.app');
    expect(out.android.intentFilters).toEqual([
      {
        action: 'VIEW',
        autoVerify: true,
        data: [{ scheme: 'https', host: 'mi-boda.eventops.app', pathPrefix: '/invitado' }],
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ]);
    // El resto de la configuración no se pierde.
    expect(out.ios.infoPlist).toEqual({ UIBackgroundModes: ['fetch'] });
    expect(out.android.package).toBe('com.eventops.app');
    expect(out.android.permissions).toEqual(['READ_CONTACTS']);
  });

  test('una base raíz produce pathPrefix "/"', () => {
    expect(apply('https://mi-boda.eventops.app').android.intentFilters[0].data[0].pathPrefix).toBe('/');
  });

  test('es idempotente: aplicarlo dos veces no duplica', () => {
    const once = plugin.applyAppLinks(baseConfig(), BASE);
    const twice = plugin.applyAppLinks(once, BASE);
    expect(twice.ios.associatedDomains).toEqual(['applinks:mi-boda.eventops.app']);
    expect(twice.android.intentFilters).toHaveLength(1);
  });

  test('conserva declaraciones previas de otros dominios', () => {
    const config: any = baseConfig();
    config.ios.associatedDomains = ['applinks:otro.app'];
    config.android.intentFilters = [{ action: 'VIEW', data: [{ scheme: 'https', host: 'otro.app' }] }];
    const out = plugin.applyAppLinks(config, BASE);
    expect(out.ios.associatedDomains).toEqual(['applinks:otro.app', 'applinks:mi-boda.eventops.app']);
    expect(out.android.intentFilters).toHaveLength(2);
  });

  test('una base inválida rompe el build con un mensaje accionable', () => {
    expect(() => apply('http://localhost:3000/invitado')).toThrow(/EXPO_PUBLIC_INVITE_BASE_URL/);
    expect(() => apply('http://localhost:3000/invitado')).toThrow(/https/);
    expect(() => apply('https://*.eventops.app/invitado')).toThrow(/unsafe/);
  });

  test('respeta un bundleIdentifier ya declarado', () => {
    const config: any = baseConfig();
    config.ios.bundleIdentifier = 'app.eventops.otro';
    expect(plugin.applyAppLinks(config, BASE).ios.bundleIdentifier).toBe('app.eventops.otro');
  });

  test('el wrapper lee la variable de entorno que documenta .env.example', () => {
    const source = read('plugins/withInviteAppLinks.js');
    expect(source).toContain(`process.env.${ENV_KEY}`);
    expect(read('.env.example')).toContain(ENV_KEY);
  });
});

describe('app.json', () => {
  const app = JSON.parse(read('app.json')).expo;

  test('registra el plugin de app links', () => {
    expect(app.plugins).toContain('./plugins/withInviteAppLinks');
  });

  test('el bundle id de iOS coincide con el package de Android', () => {
    expect(app.ios.bundleIdentifier).toBe(app.android.package);
  });

  test('mantiene el esquema propio que usan los deep links', () => {
    expect(app.scheme).toBe('eventops');
  });
});

describe('guard de sesión', () => {
  const source = read('src/auth/AuthProvider.tsx');

  test('deja pasar un app link de invitación sin sesión', () => {
    expect(source).toContain('isPublicInvitePath');
    expect(source).toContain('process.env.EXPO_PUBLIC_INVITE_BASE_URL');
    expect(source).toMatch(/!inRsvp && !inAppLink/);
  });

  test('mantiene las excepciones públicas que ya existían', () => {
    for (const guard of ["'invite'", "'rsvp'", "'(guest)'", "'(auth)'"]) {
      expect(source).toContain(guard);
    }
  });
});

describe('ruta catch-all', () => {
  const source = read('app/[...rest].tsx');

  test('traduce el enlace entrante y redirige a /rsvp/<slug>', () => {
    expect(source).toContain('resolveIncomingInvite');
    expect(source).toContain('inviteRouteForSlug');
    expect(source).toContain('<Redirect href={target} />');
  });

  test('lee la base con acceso literal (Expo la sustituye en build time)', () => {
    // Sin comentarios: el propio comentario del archivo menciona `process.env[...]`.
    const code = source.replace(/^\s*\/\/.*$/gm, '');
    expect(code).toContain('process.env.EXPO_PUBLIC_INVITE_BASE_URL');
    expect(code).not.toMatch(/process\.env\[/);
  });

  test('no deja la pantalla vacía cuando el enlace no es una invitación', () => {
    expect(source).toContain('INCOMING_INVITE_TEXT');
  });

  test('está registrada en el Stack del layout raíz', () => {
    expect(read('app/_layout.tsx')).toContain('name="[...rest]"');
  });
});
