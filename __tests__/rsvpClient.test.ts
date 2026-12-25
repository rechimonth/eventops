// HITO 63: contrato del borde HTTP de la pantalla pública de RSVP.
//
// La capability es el slug y no hay JWT: estos tests fijan que el cliente no
// pida sesión, no invente una invitación cuando no hay backend, valide la forma
// de la respuesta con lista blanca y no borre la dieta ya guardada cuando el
// invitado no escribe nada. `fetch` se inyecta: sin red.

import fs from 'fs';
import path from 'path';
import {
  loadInvitation,
  parseInvitation,
  submitRsvp,
  SLUG_RE,
  type Invitation,
  type RsvpDeps,
  type RsvpResponse,
} from '../src/lib/rsvpClient';
import {
  ANSWER_LABEL,
  STATUS_LABEL,
  formatEventDate,
  invitationDisplay,
  outcomeDisplay,
} from '../src/live/rsvpScreen';

const SLUG = 'abcdefgh1234';
const BASE = 'https://api.test';

interface Call {
  url: string;
  init: RequestInit;
}

function reply(status: number, body?: unknown): RsvpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected token');
      return body;
    },
  };
}

const INVITATION: Invitation = {
  guestName: 'Ana Pérez',
  eventName: 'Boda Ana & Leo',
  eventDate: '2026-12-31T21:00:00.000Z',
  venue: 'Salón Azul',
  tableId: 'M2',
  rsvpStatus: 'pending',
};

function makeDeps(overrides: Partial<RsvpDeps> = {}) {
  const calls: Call[] = [];
  const deps: RsvpDeps = {
    apiBase: BASE,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return reply(200, { ok: true, invitation: INVITATION });
    },
    ...overrides,
  };
  return { deps, calls };
}

describe('loadInvitation: lectura por capability', () => {
  it('pide GET /rsvp/:slug sin Authorization y devuelve la invitación', async () => {
    const { deps, calls } = makeDeps();
    const result = await loadInvitation(deps, SLUG);

    expect(result).toEqual({ ok: true, data: INVITATION });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/rsvp/${SLUG}`);
    expect(calls[0].init.method).toBe('GET');
    const headers = (calls[0].init.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(calls[0].init.body).toBeUndefined();
  });

  it('un slug inválido no toca la red', async () => {
    const { deps, calls } = makeDeps();
    for (const bad of ['', 'corto', 'con espacios', 'a'.repeat(65), "x';drop table"]) {
      const result = await loadInvitation(deps, bad);
      expect(result).toMatchObject({ ok: false, code: 'invalid_slug' });
    }
    expect(calls).toHaveLength(0);
  });

  it('sin backend responde no_backend: nunca fabrica una invitación', async () => {
    const { deps, calls } = makeDeps({ apiBase: '   ' });
    const result = await loadInvitation(deps, SLUG);

    expect(result).toMatchObject({ ok: false, code: 'no_backend' });
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('normaliza las barras finales del base', async () => {
    const { deps, calls } = makeDeps({ apiBase: 'https://api.test///' });
    await loadInvitation(deps, SLUG);
    expect(calls[0].url).toBe(`https://api.test/rsvp/${SLUG}`);
  });

  it.each([
    [404, 'not_found'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [503, 'unavailable'],
    [400, 'client'],
  ] as const)('HTTP %i se reporta como %s', async (status, code) => {
    const { deps } = makeDeps({ fetch: async () => reply(status, { ok: false }) });
    const result = await loadInvitation(deps, SLUG);

    expect(result).toMatchObject({ ok: false, code, status });
  });

  it('distingue red caída de timeout', async () => {
    const offline = makeDeps({
      fetch: async () => {
        throw new TypeError('Network request failed');
      },
    });
    const aborted = makeDeps({
      fetch: async () => {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      },
    });

    expect(await loadInvitation(offline.deps, SLUG)).toMatchObject({ ok: false, code: 'network' });
    expect(await loadInvitation(aborted.deps, SLUG)).toMatchObject({ ok: false, code: 'timeout' });
  });

  it('un 2xx sin JSON válido es bad_response', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(200) });
    expect(await loadInvitation(deps, SLUG)).toMatchObject({ ok: false, code: 'bad_response' });
  });
});

describe('parseInvitation: lista blanca estricta', () => {
  const wrap = (invitation: unknown) => ({ ok: true, invitation });

  it('acepta la forma completa y descarta campos extra', () => {
    const parsed = parseInvitation(wrap({ ...INVITATION, ownerId: 'uuid-secreto', phone: '+54' }));

    expect(parsed).toEqual(INVITATION);
    expect(Object.keys(parsed ?? {})).toEqual([
      'guestName',
      'eventName',
      'eventDate',
      'venue',
      'tableId',
      'rsvpStatus',
    ]);
  });

  it('acepta venue y tableId nulos', () => {
    expect(parseInvitation(wrap({ ...INVITATION, venue: null, tableId: null }))).toEqual({
      ...INVITATION,
      venue: null,
      tableId: null,
    });
  });

  it.each([
    ['sin ok', { invitation: INVITATION }],
    ['ok distinto de true', { ok: 'sí', invitation: INVITATION }],
    ['sin invitation', { ok: true }],
    ['invitation no es objeto', { ok: true, invitation: [] }],
    ['sin nombre', wrap({ ...INVITATION, guestName: '' })],
    ['fecha inválida', wrap({ ...INVITATION, eventDate: '31/12/2026' })],
    ['estado desconocido', wrap({ ...INVITATION, rsvpStatus: 'tal vez' })],
    ['venue con tipo raro', wrap({ ...INVITATION, venue: 42 })],
    ['tableId con tipo raro', wrap({ ...INVITATION, tableId: { a: 1 } })],
  ])('%s => null (bad_response en el cliente)', (_name, body) => {
    expect(parseInvitation(body)).toBeNull();
  });
});

describe('submitRsvp: respuesta del invitado', () => {
  it('manda solo slug y estado cuando no hay dieta (no borra la guardada)', async () => {
    const { deps, calls } = makeDeps({ fetch: async (url, init) => {
      calls.push({ url, init });
      return reply(200, { ok: true });
    } });
    const result = await submitRsvp(deps, { slug: SLUG, status: 'confirmed' });

    expect(result).toEqual({ ok: true, data: { status: 'confirmed' } });
    expect(calls[0].url).toBe(`${BASE}/rsvp`);
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Authorization).toBeUndefined();
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toEqual({ slug: SLUG, status: 'confirmed' });
    expect('dietary' in body).toBe(false);
  });

  it('incluye la dieta recortada cuando el invitado la escribe', async () => {
    const { deps, calls } = makeDeps({ fetch: async (url, init) => {
      calls.push({ url, init });
      return reply(200, { ok: true });
    } });
    await submitRsvp(deps, { slug: SLUG, status: 'declined', dietary: '  celíaco  ' });

    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      slug: SLUG,
      status: 'declined',
      dietary: 'celíaco',
    });
  });

  it('recorta la dieta a 200 caracteres', async () => {
    const { deps, calls } = makeDeps({ fetch: async (url, init) => {
      calls.push({ url, init });
      return reply(200, { ok: true });
    } });
    await submitRsvp(deps, { slug: SLUG, status: 'confirmed', dietary: 'a'.repeat(500) });

    expect(JSON.parse(String(calls[0].init.body)).dietary).toHaveLength(200);
  });

  it('una dieta en blanco se omite del cuerpo', async () => {
    const { deps, calls } = makeDeps({ fetch: async (url, init) => {
      calls.push({ url, init });
      return reply(200, { ok: true });
    } });
    await submitRsvp(deps, { slug: SLUG, status: 'confirmed', dietary: '   ' });

    expect(JSON.parse(String(calls[0].init.body))).toEqual({ slug: SLUG, status: 'confirmed' });
  });

  it('rechaza slug o estado inválidos sin llamar a fetch', async () => {
    const { deps, calls } = makeDeps();
    expect(await submitRsvp(deps, { slug: 'bad', status: 'confirmed' })).toMatchObject({
      ok: false,
      code: 'invalid_slug',
    });
    expect(
      await submitRsvp(deps, { slug: SLUG, status: 'quizas' as never }),
    ).toMatchObject({ ok: false, code: 'client' });
    expect(calls).toHaveLength(0);
  });

  it('sin backend responde no_backend sin llamar a fetch', async () => {
    const { deps, calls } = makeDeps({ apiBase: '' });
    expect(await submitRsvp(deps, { slug: SLUG, status: 'confirmed' })).toMatchObject({
      ok: false,
      code: 'no_backend',
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    [404, 'not_found'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [400, 'client'],
  ] as const)('HTTP %i se reporta como %s', async (status, code) => {
    const { deps } = makeDeps({ fetch: async () => reply(status, { ok: false }) });
    expect(await submitRsvp(deps, { slug: SLUG, status: 'confirmed' })).toMatchObject({
      ok: false,
      code,
    });
  });

  it('un 200 con ok:false es bad_response (no se finge éxito)', async () => {
    const { deps } = makeDeps({ fetch: async () => reply(200, { ok: false }) });
    const result = await submitRsvp(deps, { slug: SLUG, status: 'confirmed' });

    expect(result).toMatchObject({ ok: false, code: 'bad_response' });
    expect(result.ok).toBe(false);
  });
});

describe('modelo de vista', () => {
  it('invitationDisplay lista nombre, evento, fecha y estado', () => {
    const d = invitationDisplay({ ok: true, data: INVITATION });

    expect(d.tone).toBe('ok');
    expect(d.lines[0]).toBe('Ana Pérez');
    expect(d.lines[1]).toBe('Boda Ana & Leo');
    expect(d.lines[2]).toContain('2026');
    expect(d.lines).toContain('Salón Azul');
    expect(d.lines).toContain('Mesa M2');
    expect(d.lines).toContain(STATUS_LABEL.pending);
  });

  it('omite venue y mesa cuando no vienen', () => {
    const d = invitationDisplay({
      ok: true,
      data: { ...INVITATION, venue: null, tableId: null },
    });

    expect(d.lines).toEqual(['Ana Pérez', 'Boda Ana & Leo', d.lines[2], STATUS_LABEL.pending]);
  });

  it('un error no filtra datos de la invitación', () => {
    const d = invitationDisplay({ ok: false, code: 'not_found', message: 'x' });

    expect(d.tone).toBe('error');
    expect(d.lines).toEqual(['No encontramos esta invitación.']);
    expect(d.invitation).toBeUndefined();
  });

  it('outcomeDisplay confirma la respuesta registrada', () => {
    expect(outcomeDisplay({ ok: true, data: { status: 'confirmed' } })).toEqual({
      tone: 'ok',
      message: `¡Gracias! Registramos: ${ANSWER_LABEL.confirmed}.`,
    });
    expect(
      outcomeDisplay({ ok: false, code: 'network', message: 'Sin conexión' }),
    ).toMatchObject({ tone: 'error' });
  });

  it('formatEventDate no rompe con una fecha inválida', () => {
    expect(formatEventDate('no-es-fecha')).toBe('no-es-fecha');
    const formatted = formatEventDate('2026-12-31T21:00:00.000Z');
    expect(formatted).toContain('2026');
    expect(formatted).not.toContain('Invalid');
  });

  it('STATUS_LABEL y ANSWER_LABEL cubren todos los estados', () => {
    for (const s of ['pending', 'confirmed', 'declined'] as const) {
      expect(STATUS_LABEL[s].length).toBeGreaterThan(0);
    }
    for (const a of ['confirmed', 'declined'] as const) {
      expect(ANSWER_LABEL[a].length).toBeGreaterThan(0);
    }
  });

  it('SLUG_RE coincide con el del backend', () => {
    expect(SLUG_RE.source).toBe('^[A-Za-z0-9_-]{8,64}$');
  });
});

describe('cableado de la pantalla pública', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  it('la pantalla usa el cliente y el modelo de vista', () => {
    const src = read('app/rsvp/[slug].tsx');
    expect(src).toMatch(/loadInvitation/);
    expect(src).toMatch(/submitRsvp/);
    expect(src).toMatch(/invitationDisplay/);
    expect(src).toMatch(/outcomeDisplay/);
    expect(src).toMatch(/useLocalSearchParams/);
  });

  it('el guard deja pasar rsvp sin sesión y el stack la registra', () => {
    const auth = read('src/auth/AuthProvider.tsx');
    expect(auth).toMatch(/segments\[0\] === 'rsvp'/);
    expect(auth).toMatch(/!inRsvp/);

    const layout = read('app/_layout.tsx');
    expect(layout).toMatch(/name="rsvp\/\[slug\]"/);
  });

  it('la pantalla no importa el cliente service_role ni la base local', () => {
    const src = read('app/rsvp/[slug].tsx');
    expect(src).not.toMatch(/service_role|SERVICE_ROLE/);
    expect(src).not.toMatch(/watermelondb|src\/db\//);
    expect(src).not.toMatch(/@supabase/);
  });
});
