import fs from 'fs';
import path from 'path';
import {
  generateDistinctInviteSlug,
  INVITE_ROTATION_ERROR_TEXT,
  INVITE_ROTATION_WARNING,
  planInviteRotation,
  ROTATION_ATTEMPTS,
  rotationPrompt,
} from '../src/live/inviteRotation';

const CURRENT = 'a'.repeat(32);
const NEXT = 'b'.repeat(32);

describe('planInviteRotation', () => {
  test('genera un slug nuevo válido y distinto, sin tocar el anterior', () => {
    const plan = planInviteRotation({ currentSlug: CURRENT, generate: () => NEXT });
    expect(plan).toEqual({
      ok: true,
      slug: NEXT,
      previousSlug: CURRENT,
      warning: INVITE_ROTATION_WARNING,
    });
  });

  test('acepta un slug propuesto válido y distinto', () => {
    const plan = planInviteRotation({ currentSlug: CURRENT, nextSlug: 'slug-elegido-1' });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.slug).toBe('slug-elegido-1');
  });

  test('sin slug actual válido no hay nada que rotar', () => {
    const invalid = [undefined, null, '', 'short', 'bad slug', 'x'.repeat(65), 42, {}];
    for (const currentSlug of invalid) {
      const plan = planInviteRotation({ currentSlug, generate: () => NEXT });
      expect(plan).toEqual({
        ok: false,
        code: 'invalid_current',
        message: INVITE_ROTATION_ERROR_TEXT.invalid_current,
      });
    }
  });

  test('rechaza un slug propuesto con formato inválido', () => {
    for (const nextSlug of ['', 'short', 'bad slug', 'x'.repeat(65), null, 42]) {
      const plan = planInviteRotation({ currentSlug: CURRENT, nextSlug });
      expect(plan).toEqual({
        ok: false,
        code: 'invalid_next',
        message: INVITE_ROTATION_ERROR_TEXT.invalid_next,
      });
    }
  });

  test('no recorta espacios para "arreglar" un slug inválido', () => {
    const plan = planInviteRotation({ currentSlug: CURRENT, nextSlug: `  ${NEXT}  ` });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.code).toBe('invalid_next');
  });

  test('un slug igual al actual no es una rotación', () => {
    const plan = planInviteRotation({ currentSlug: CURRENT, nextSlug: CURRENT });
    expect(plan).toEqual({
      ok: false,
      code: 'unchanged',
      message: INVITE_ROTATION_ERROR_TEXT.unchanged,
    });
  });

  test('si el generador repite el actual, reintenta y termina en colisión', () => {
    const generate = jest.fn(() => CURRENT);
    const plan = planInviteRotation({ currentSlug: CURRENT, generate });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.code).toBe('collision');
    expect(generate).toHaveBeenCalledTimes(ROTATION_ATTEMPTS);
  });

  test('descarta slugs inválidos del generador y sigue intentando', () => {
    const values = ['bad slug', '', NEXT];
    const generate = jest.fn(() => values.shift() ?? NEXT);
    const plan = planInviteRotation({ currentSlug: CURRENT, generate });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.slug).toBe(NEXT);
    expect(generate).toHaveBeenCalledTimes(3);
  });

  test('el aviso nombra el enlace viejo y la sincronización, sin valores vacíos', () => {
    expect(INVITE_ROTATION_WARNING).toMatch(/enlace anterior dejará de funcionar/);
    expect(INVITE_ROTATION_WARNING).toMatch(/sincronice/);
    expect(INVITE_ROTATION_WARNING).not.toMatch(/undefined|null|NaN/);
  });
});

describe('generateDistinctInviteSlug', () => {
  test('devuelve el primer candidato válido y distinto', () => {
    const values = [CURRENT, 'bad slug', NEXT];
    expect(generateDistinctInviteSlug(CURRENT, () => values.shift() ?? NEXT)).toBe(NEXT);
  });

  test('devuelve null cuando se agotan los intentos', () => {
    expect(generateDistinctInviteSlug(CURRENT, () => CURRENT, 3)).toBeNull();
    expect(generateDistinctInviteSlug(CURRENT, () => 'bad slug', 2)).toBeNull();
  });

  test('respeta el límite de intentos pedido', () => {
    const generate = jest.fn(() => CURRENT);
    generateDistinctInviteSlug(CURRENT, generate, 5);
    expect(generate).toHaveBeenCalledTimes(5);
  });
});

describe('rotationPrompt', () => {
  test('nombra al invitado en el título y repite el aviso', () => {
    const prompt = rotationPrompt('Ana Gómez');
    expect(prompt.title).toBe('¿Rotar el enlace de Ana Gómez?');
    expect(prompt.message).toContain(INVITE_ROTATION_WARNING);
  });

  test('sin nombre usa un título genérico', () => {
    expect(rotationPrompt(undefined).title).toBe('¿Rotar el enlace del invitado?');
    expect(rotationPrompt('   ').title).toBe('¿Rotar el enlace del invitado?');
  });

  test('colapsa espacios y quita controles del nombre', () => {
    const prompt = rotationPrompt('  Ana\n\tGómez  ');
    expect(prompt.title).toBe('¿Rotar el enlace de Ana Gómez?');
    expect(prompt.title).not.toMatch(/[\n\t]/);
  });

  test('acota nombres largos para que el diálogo nativo no se desborde', () => {
    const prompt = rotationPrompt('x'.repeat(200));
    expect(prompt.title.length).toBeLessThanOrEqual(80);
  });
});

describe('cableado en la app', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

  test('el dashboard pide confirmación nativa antes de rotar', () => {
    const src = read('app/(organizer)/dashboard.tsx');
    expect(src).toMatch(/import \{[^}]*\bAlert\b[^}]*\} from 'react-native'/);
    expect(src).toMatch(/import \{ INVITE_ROTATION_WARNING, rotationPrompt \} from '\.\.\/\.\.\/src\/live\/inviteRotation'/);
    expect(src).toMatch(/Alert\.alert\(prompt\.title, prompt\.message/);
    expect(src).toMatch(/<Button title="Rotar enlace"/);
  });

  test('la rotación llega al repositorio a través del proveedor live', () => {
    const dash = read('app/(organizer)/dashboard.tsx');
    const live = read('src/live/LiveProvider.tsx');
    expect(dash).toMatch(/onRotate=\{\(\) => rotateGuest\(g\)\}/);
    expect(dash).toMatch(/await rotateInvite\(guest\.id\)/);
    expect(live).toMatch(/rotateInvite: \(guestId: string\) => Promise<void>/);
    expect(live).toMatch(/repo\.rotateGuestInviteSlug\(database, guestId/);
  });
});
