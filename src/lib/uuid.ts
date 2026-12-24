// UUID v4 para ids locales.
// Los ids locales DEBEN ser UUID válidos: el push los upsertea contra columnas
// `uuid` de Postgres. El id autogenerado por WatermelonDB no es un UUID.

const HEX = '0123456789abcdef';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Valida el formato canónico de un UUID (cualquier versión), sin distinguir mayúsculas. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function secureRandomBytes(length: number): Uint8Array {
  const cryptoObject = (globalThis as { crypto?: Crypto }).crypto;
  try {
    if (typeof cryptoObject?.getRandomValues === 'function') {
      return cryptoObject.getRandomValues(new Uint8Array(length));
    }
  } catch {
    // Try Expo's native CSPRNG below.
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const expoCrypto = require('expo-crypto') as { getRandomBytes?: (size: number) => Uint8Array };
    if (typeof expoCrypto?.getRandomBytes === 'function') {
      return expoCrypto.getRandomBytes(length);
    }
  } catch {
    // Fail closed below.
  }

  throw new Error('No hay un generador criptográfico seguro disponible para crear IDs');
}

/** RFC 4122 v4. Usa crypto.randomUUID si existe, si no getRandomValues, si no Math.random. */
export function newUuid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const b = secureRandomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
