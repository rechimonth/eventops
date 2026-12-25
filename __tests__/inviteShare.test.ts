import fs from 'fs';
import path from 'path';
import {
  APP_SCHEME,
  DEEP_LINK_WARNING,
  INVITE_SHARE_ERROR_TEXT,
  planInviteShare,
  shareInvitePlan,
  type ShareApi,
} from '../src/live/inviteShare';

// HITO 64: enlace y compartición de la invitación desde la app del organizador.
// El enlace es la única credencial del invitado: si se arma mal, el invitado
// recibe una URL rota o un deep link que no abre en su teléfono.

const SLUG = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const WEB_BASE = 'https://mi-boda.eventops.app/invitado';

describe('planInviteShare — slug', () => {
  test('rechaza slug ausente o mal formado sin inventar un enlace', () => {
    for (const slug of [undefined, null, '', 'corto', 'a'.repeat(65), 'bad slug', 'ñandú-slug', 123]) {
      const plan = planInviteShare({ slug, webBase: WEB_BASE });
      expect(plan.ok).toBe(false);
      if (!plan.ok) {
        expect(plan.code).toBe('invalid_slug');
        expect(plan.message).toBe(INVITE_SHARE_ERROR_TEXT.invalid_slug);
      }
    }
  });

  test('acepta el formato que genera la app (32 hex)', () => {
    const plan = planInviteShare({ slug: SLUG, webBase: WEB_BASE });
    expect(plan.ok).toBe(true);
  });
});

describe('planInviteShare — base web', () => {
  test('compone base + slug con la misma semántica que inviteUrl()', () => {
    const plan = planInviteShare({ slug: SLUG, webBase: WEB_BASE });
    expect(plan).toMatchObject({
      ok: true,
      mode: 'web',
      link: `${WEB_BASE}/${SLUG}`,
    });
    if (plan.ok) expect(plan.warning).toBeUndefined();
  });

  test('normaliza barras finales y espacios', () => {
    const plan = planInviteShare({ slug: SLUG, webBase: `  ${WEB_BASE}///  ` });
    expect(plan.ok && plan.link).toBe(`${WEB_BASE}/${SLUG}`);
  });

  test('acepta una base sin ruta', () => {
    const plan = planInviteShare({ slug: SLUG, webBase: 'https://eventos.example.com' });
    expect(plan.ok && plan.link).toBe(`https://eventos.example.com/${SLUG}`);
  });

  test('permite http sólo contra localhost (desarrollo)', () => {
    for (const base of ['http://localhost:3000/invitado', 'http://127.0.0.1:3000/invitado']) {
      const plan = planInviteShare({ slug: SLUG, webBase: base });
      expect(plan.ok && plan.mode).toBe('web');
    }
  });

  test('una base insegura es un error, no un degradado silencioso a deep link', () => {
    const bases = [
      'http://mi-boda.eventops.app/invitado', // http público
      'htp://mi-boda.eventops.app/invitado', // typo de protocolo
      'ftp://mi-boda.eventops.app',
      'javascript:alert(1)',
      'mi-boda.eventops.app/invitado', // sin protocolo
      'https://mi-boda.eventops.app/invitado?e=1', // query
      'https://mi-boda.eventops.app/invitado#top', // hash
      '   ',
    ];
    // '   ' en blanco es "no configurada" (deep link); el resto debe fallar.
    for (const base of bases.slice(0, -1)) {
      const plan = planInviteShare({ slug: SLUG, webBase: base });
      expect(plan.ok).toBe(false);
      if (!plan.ok) expect(plan.code).toBe('unsafe_base');
    }
    expect(planInviteShare({ slug: SLUG, webBase: '   ' }).ok).toBe(true);
  });
});

describe('planInviteShare — deep link', () => {
  test('sin base configurada cae al deep link y lo advierte', () => {
    const plan = planInviteShare({ slug: SLUG });
    expect(plan).toMatchObject({
      ok: true,
      mode: 'deep_link',
      link: `${APP_SCHEME}://rsvp/${SLUG}`,
      warning: DEEP_LINK_WARNING,
    });
  });

  test('respeta un esquema alternativo', () => {
    const plan = planInviteShare({ slug: SLUG, scheme: 'myapp' });
    expect(plan.ok && plan.link).toBe(`myapp://rsvp/${SLUG}`);
  });

  test('un esquema inválido no produce un enlace', () => {
    for (const scheme of ['1app', 'bad scheme', 'a_b', '']) {
      const plan = planInviteShare({ slug: SLUG, scheme });
      if (scheme === '') {
        expect(plan.ok && plan.mode).toBe('deep_link');
      } else {
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.code).toBe('invalid_scheme');
      }
    }
  });
});

describe('planInviteShare — mensaje', () => {
  test('saluda por nombre, nombra el evento e incluye el enlace una sola vez', () => {
    const plan = planInviteShare({ slug: SLUG, guestName: 'Ana', eventName: 'Boda de Ana y Beto', webBase: WEB_BASE });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.title).toBe('Invitación a Boda de Ana y Beto');
    expect(plan.message).toContain('¡Hola Ana!');
    expect(plan.message).toContain('Boda de Ana y Beto');
    expect(plan.message).toContain(`${WEB_BASE}/${SLUG}`);
    expect(plan.message.split(plan.link)).toHaveLength(2);
    expect(plan.message).toContain('Confirmá tu asistencia');
  });

  test('sin nombres no imprime undefined ni null', () => {
    const plan = planInviteShare({ slug: SLUG, guestName: null, eventName: undefined, webBase: WEB_BASE });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.title).toBe('Invitación');
    expect(plan.message.startsWith('¡Hola!')).toBe(true);
    expect(plan.message).not.toMatch(/undefined|null|NaN/);
  });

  test('normaliza espacios y controles del nombre', () => {
    const plan = planInviteShare({
      slug: SLUG,
      guestName: '  Ana\t\n  María  ',
      eventName: 'Boda',
      webBase: WEB_BASE,
    });
    expect(plan.ok && plan.message.startsWith('¡Hola Ana María!')).toBe(true);
  });

  test('acota nombres larguísimos', () => {
    const plan = planInviteShare({ slug: SLUG, guestName: 'x'.repeat(500), webBase: WEB_BASE });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.message.length).toBeLessThan(60 + 200);
    expect(plan.message).toContain('x'.repeat(80));
    expect(plan.message).not.toContain('x'.repeat(81));
  });
});

describe('shareInvitePlan', () => {
  const plan = planInviteShare({ slug: SLUG, guestName: 'Ana', eventName: 'Boda', webBase: WEB_BASE });

  test('pasa título y mensaje, sin url duplicada, y reporta "shared"', async () => {
    const calls: Record<string, unknown>[] = [];
    const share: ShareApi = {
      share: async (data) => {
        calls.push(data as Record<string, unknown>);
        return { action: 'sharedAction' };
      },
    };
    const outcome = await shareInvitePlan(plan, share);
    expect(outcome).toEqual({ ok: true, action: 'shared' });
    expect(calls).toHaveLength(1);
    expect(calls[0].title).toBe('Invitación a Boda');
    expect(String(calls[0].message)).toContain(`${WEB_BASE}/${SLUG}`);
    expect(calls[0]).not.toHaveProperty('url');
  });

  test('distingue cancelar de compartir', async () => {
    const outcome = await shareInvitePlan(plan, { share: async () => ({ action: 'dismissedAction' }) });
    expect(outcome).toEqual({ ok: true, action: 'dismissed' });
  });

  test('un fallo del sistema de compartir no se propaga como éxito', async () => {
    const outcome = await shareInvitePlan(plan, {
      share: async () => {
        throw new Error('boom');
      },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.message).toContain('No se pudo');
  });

  test('un plan inválido no abre el menú de compartir', async () => {
    let called = false;
    const share: ShareApi = {
      share: async () => {
        called = true;
        return { action: 'sharedAction' };
      },
    };
    const bad = planInviteShare({ slug: 'no valido', webBase: WEB_BASE });
    const outcome = await shareInvitePlan(bad, share);
    expect(called).toBe(false);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.message).toBe(INVITE_SHARE_ERROR_TEXT.invalid_slug);
  });
});

describe('cableado en la pantalla del organizador', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

  test('el dashboard usa el modelo puro y el Share del sistema', () => {
    const src = read('app/(organizer)/dashboard.tsx');
    expect(src).toMatch(/import \{[^}]*planInviteShare[^}]*\} from '\.\.\/\.\.\/src\/live\/inviteShare'/);
    expect(src).toMatch(/import \{[^}]*\bShare\b[^}]*\} from 'react-native'/);
    expect(src).toMatch(/shareInvitePlan\(plan, Share\)/);
    expect(src).toMatch(/webBase: process\.env\.EXPO_PUBLIC_INVITE_BASE_URL/);
  });

  test('cada invitado ofrece el botón de compartir con su plan', () => {
    const src = read('app/(organizer)/dashboard.tsx');
    expect(src).toMatch(/onShare=\{shareGuest\}/);
    expect(src).toMatch(/sharePlan=\{sharePlanFor\(g\)\}/);
    expect(src).toMatch(/<Button title="Compartir"/);
  });

  test('.env.example documenta la base que compila la app', () => {
    const env = read('.env.example');
    expect(env).toMatch(/^EXPO_PUBLIC_INVITE_BASE_URL=/m);
  });
});
