// HITO 65: rotación del `invite_slug` (capability del invitado).
//
// El slug es la única credencial del RSVP público: si se filtra (reenvío, captura
// de pantalla, grupo equivocado) no había forma de revocarlo. Rotarlo cambia la
// capability; el enlace anterior deja de servir cuando el cambio llega a
// Supabase, porque la escritura es local-first como todas las de la app.
//
// Módulo puro: no toca la base ni la red. El repositorio aplica el plan y el
// motor de sync lo empuja.

import { generateInviteSlug, isValidInviteSlug } from '../lib/inviteSlug';

/** Intentos antes de declarar colisión. 128 bits hacen esto teórico. */
export const ROTATION_ATTEMPTS = 8;
const MAX_NAME_LENGTH = 48;

export const INVITE_ROTATION_WARNING =
  'El enlace anterior dejará de funcionar cuando la rotación se sincronice. ' +
  'Si ya lo enviaste, enviá el nuevo.';

export type InviteRotationErrorCode =
  | 'invalid_current' // el invitado no tiene una capability válida que rotar
  | 'invalid_next' // el slug propuesto no cumple el formato compartido
  | 'unchanged' // el slug propuesto es el actual: no hay rotación
  | 'collision'; // el generador no produjo un slug válido y distinto

export const INVITE_ROTATION_ERROR_TEXT: Record<InviteRotationErrorCode, string> = {
  invalid_current: 'Este invitado no tiene un enlace válido para rotar.',
  invalid_next: 'El enlace nuevo no tiene un formato válido.',
  unchanged: 'El enlace nuevo es igual al actual: no se rota.',
  collision: 'No se pudo generar un enlace nuevo válido y distinto; intentá de nuevo.',
};

export interface InviteRotationRequest {
  currentSlug: unknown;
  /** Slug ya elegido. Si falta, se genera uno distinto con `generate`. */
  nextSlug?: unknown;
  /** Inyectable en pruebas; por defecto `generateInviteSlug`. */
  generate?: () => string;
  guestName?: unknown;
}

export type InviteRotationPlan =
  | { ok: true; slug: string; previousSlug: string; warning: string }
  | { ok: false; code: InviteRotationErrorCode; message: string };

export interface InviteRotationPrompt {
  title: string;
  message: string;
}

function errorPlan(code: InviteRotationErrorCode): InviteRotationPlan {
  return { ok: false, code, message: INVITE_ROTATION_ERROR_TEXT[code] };
}

/**
 * Devuelve un slug válido distinto de `current`, o `null` si el generador no lo
 * logra en `attempts` intentos. Un generador que devuelva basura no cuela: se
 * descarta y se sigue intentando.
 */
export function generateDistinctInviteSlug(
  current: string,
  generate: () => string = generateInviteSlug,
  attempts = ROTATION_ATTEMPTS,
): string | null {
  for (let i = 0; i < attempts; i++) {
    const candidate = generate();
    if (!isValidInviteSlug(candidate)) continue;
    if (candidate !== current) return candidate;
  }
  return null;
}

/**
 * Decide el slug nuevo. No normaliza el slug propuesto: recortar espacios
 * convertiría en válido algo que el backend y la migración 0009 rechazan.
 */
export function planInviteRotation(request: InviteRotationRequest): InviteRotationPlan {
  const current = request.currentSlug;
  if (!isValidInviteSlug(current)) return errorPlan('invalid_current');

  let next: string;
  if (request.nextSlug === undefined) {
    const generated = generateDistinctInviteSlug(current, request.generate ?? generateInviteSlug);
    if (generated === null) return errorPlan('collision');
    next = generated;
  } else {
    if (!isValidInviteSlug(request.nextSlug)) return errorPlan('invalid_next');
    if (request.nextSlug === current) return errorPlan('unchanged');
    next = request.nextSlug;
  }

  return { ok: true, slug: next, previousSlug: current, warning: INVITE_ROTATION_WARNING };
}

function cleanName(value: unknown, max = MAX_NAME_LENGTH): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\s+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
    .trim();
}

/** Texto de la confirmación nativa: rotar es destructivo para el enlace viejo. */
export function rotationPrompt(guestName?: unknown): InviteRotationPrompt {
  const name = cleanName(guestName);
  return {
    title: name ? `¿Rotar el enlace de ${name}?` : '¿Rotar el enlace del invitado?',
    message: `${INVITE_ROTATION_WARNING} Después tenés que compartir el enlace nuevo.`,
  };
}
