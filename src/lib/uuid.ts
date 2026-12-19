// UUID v4 para ids locales.
// Los ids locales DEBEN ser UUID válidos: el push los upsertea contra columnas
// `uuid` de Postgres. El id autogenerado por WatermelonDB no es un UUID.

const HEX = '0123456789abcdef';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Valida el formato canónico de un UUID (cualquier versión), sin distinguir mayúsculas. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function fallbackUuid(): string {
  let out = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) out += '-';
    else if (i === 14) out += '4';
    else if (i === 19) out += HEX[(Math.floor(Math.random() * 4) + 8) & 0xf];
    else out += HEX[Math.floor(Math.random() * 16)];
  }
  return out;
}

/** RFC 4122 v4. Usa crypto.randomUUID si existe, si no getRandomValues, si no Math.random. */
export function newUuid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues) {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return fallbackUuid();
}
