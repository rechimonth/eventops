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

function secureRandomBytes(length: number): Uint8Array {
  const cryptoObject = (globalThis as { crypto?: Crypto }).crypto;
  try {
    if (typeof cryptoObject?.getRandomValues === 'function') {
      return cryptoObject.getRandomValues(new Uint8Array(length));
    }
  } catch {
    // Try the Expo native CSPRNG below. Never downgrade to Math.random.
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const expoCrypto = require('expo-crypto') as { getRandomBytes?: (size: number) => Uint8Array };
    if (typeof expoCrypto?.getRandomBytes === 'function') {
      return expoCrypto.getRandomBytes(length);
    }
  } catch {
    // Fail closed below when neither source is available.
  }

  throw new Error('No hay un generador criptográfico seguro disponible para crear la invitación');
}

/** 128 bits aleatorios en hex, sin guiones: URL-safe y dentro del formato 0009. */
export function generateInviteSlug(): string {
  const bytes = secureRandomBytes(16);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
