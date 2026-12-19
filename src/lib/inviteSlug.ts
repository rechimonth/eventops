// Capability slug del RSVP público.
//
// El backend identifica al invitado por `invite_slug` (POST /rsvp). Ese slug es
// la única credencial del flujo público, así que debe ser aleatorio e
// inadivinable: nunca derivado del nombre. 128 bits en hex (32 caracteres)
// entran en el formato URL-safe que valida el backend y la migración 0009.

const SLUG_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function isValidInviteSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG_RE.test(value);
}

function fallbackHex(): string {
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 32; i++) out += hex[Math.floor(Math.random() * 16)];
  return out;
}

/** 128 bits aleatorios en hex, sin guiones: URL-safe y dentro del formato 0009. */
export function generateInviteSlug(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.getRandomValues) {
    const bytes = c.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return fallbackHex();
}
