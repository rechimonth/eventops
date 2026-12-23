// HITO 54: cifrado en reposo de la base local (campo a campo).
//
// El pendiente de mayor peso desde el HITO 20: WatermelonDB guarda la base en
// SQLite/IndexedDB EN CLARO. `SQLCipher` no es una opción aquí porque el
// adaptador SQLite de WatermelonDB no acepta clave; envolver el archivo
// tampoco, porque el adaptador es quien lo abre. Así que se cifra en el
// borde de la capa de datos: las columnas con PII se guardan selladas y se
// abren en memoria.
//
// Diseño:
//   * AES-256-GCM (@noble/ciphers, JS puro y auditado: no requiere módulo
//     nativo, así que funciona en Hermes y en Jest).
//   * Sobre `enc1.<iv_b64url>.<ct_b64url>` (ct incluye el tag de 16 bytes).
//   * AAD = `<tabla>.<columna>`: un texto cifrado de `guests.phone` no se puede
//     reinsertar como `providers.phone` ni como `guests.dietary`. (No se ata a
//     la fila; ver límites en PROGRESS.md.)
//   * Sin llave instalada el sellado es identidad (mocks/web/Expo Go) y un
//     valor sellado NO se puede abrir: se falla cerrado, nunca se devuelve el
//     sobre como si fuera el dato.
//
// Este módulo es puro (sin React Native ni WatermelonDB) para poder probarlo
// en CI, incluido un contraste contra `node:crypto`.

import { gcm } from '@noble/ciphers/aes';

export const ENVELOPE_PREFIX = 'enc1.';
export const KEY_BYTES = 32;
export const IV_BYTES = 12;

/** Columnas con dato personal que se guardan cifradas en el dispositivo. */
export const SENSITIVE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  events: ['venue'],
  guests: ['full_name', 'phone', 'dietary', 'invite_slug'],
  providers: ['phone'],
  audit_logs: ['diff'],
};

export type FieldCryptoErrorCode = 'NO_KEY' | 'MALFORMED' | 'AUTH' | 'BAD_KEY';

export class FieldCryptoError extends Error {
  readonly code: FieldCryptoErrorCode;

  constructor(code: FieldCryptoErrorCode, message: string) {
    super(message);
    this.name = 'FieldCryptoError';
    this.code = code;
  }
}

export type RandomBytes = (length: number) => Uint8Array;

export interface FieldCipher {
  readonly algorithm: 'aes-256-gcm';
  /** Texto plano -> sobre `enc1.*`. */
  seal(plaintext: string, aad: string): string;
  /** Sobre `enc1.*` -> texto plano. Lanza `FieldCryptoError` si no autentica. */
  open(sealed: string, aad: string): string;
}

// --- Codificaciones (Hermes no garantiza TextEncoder/atob ni Buffer) --------

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_INDEX: Record<string, number> = (() => {
  const index: Record<string, number> = {};
  for (let i = 0; i < B64URL.length; i += 1) index[B64URL[i]] = i;
  return index;
})();

export function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64URL[b0 >> 2];
    out += B64URL[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += B64URL[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += B64URL[b2 & 0x3f];
  }
  return out;
}

export function fromBase64Url(text: string): Uint8Array {
  if (text.length % 4 === 1) throw new FieldCryptoError('MALFORMED', 'base64url inválido');
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const c0 = B64URL_INDEX[text[i]];
    const c1 = B64URL_INDEX[text[i + 1]];
    if (c0 === undefined || c1 === undefined) {
      throw new FieldCryptoError('MALFORMED', 'base64url inválido');
    }
    out.push((c0 << 2) | (c1 >> 4));
    const c2 = i + 2 < text.length ? B64URL_INDEX[text[i + 2]] : undefined;
    const c3 = i + 3 < text.length ? B64URL_INDEX[text[i + 3]] : undefined;
    if (c2 !== undefined) out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
    if (c2 !== undefined && c3 !== undefined) out.push(((c2 & 0x03) << 6) | c3);
  }
  return new Uint8Array(out);
}

export function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

export function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    let cp: number;
    if (b0 < 0x80) {
      cp = b0;
      i += 1;
    } else if (b0 < 0xe0) {
      cp = ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      i += 2;
    } else if (b0 < 0xf0) {
      cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      i += 3;
    } else {
      cp =
        ((b0 & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      i += 4;
    }
    out += String.fromCodePoint(cp);
  }
  return out;
}

/** AAD determinista: ata el sobre a su tabla y columna. */
export function aadFor(table: string, column: string): string {
  return `${table}.${column}`;
}

export function isSealed(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(ENVELOPE_PREFIX);
}

// --- Cifrador ---------------------------------------------------------------

export function createFieldCipher(key: Uint8Array, random: RandomBytes): FieldCipher {
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES) {
    throw new FieldCryptoError('BAD_KEY', `la llave debe tener ${KEY_BYTES} bytes`);
  }
  const copy = new Uint8Array(key);

  return {
    algorithm: 'aes-256-gcm',
    seal(plaintext, aad) {
      const iv = random(IV_BYTES);
      if (!(iv instanceof Uint8Array) || iv.length !== IV_BYTES) {
        throw new FieldCryptoError('BAD_KEY', 'la fuente aleatoria devolvió un IV inválido');
      }
      const ct = gcm(copy, iv, utf8Encode(aad)).encrypt(utf8Encode(plaintext));
      return `${ENVELOPE_PREFIX}${toBase64Url(iv)}.${toBase64Url(ct)}`;
    },
    open(sealed, aad) {
      if (!isSealed(sealed)) {
        throw new FieldCryptoError('MALFORMED', 'el valor no es un sobre enc1');
      }
      const parts = sealed.slice(ENVELOPE_PREFIX.length).split('.');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new FieldCryptoError('MALFORMED', 'sobre enc1 incompleto');
      }
      const iv = fromBase64Url(parts[0]);
      const ct = fromBase64Url(parts[1]);
      if (iv.length !== IV_BYTES || ct.length < 16) {
        throw new FieldCryptoError('MALFORMED', 'sobre enc1 con tamaños imposibles');
      }
      try {
        return utf8Decode(gcm(copy, iv, utf8Encode(aad)).decrypt(ct));
      } catch (error) {
        // GCM no distingue "llave equivocada" de "dato alterado": ambas son un
        // fallo de autenticación y se reportan igual.
        throw new FieldCryptoError(
          'AUTH',
          `no se pudo autenticar el dato cifrado (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    },
  };
}

// --- Registro del cifrador activo -------------------------------------------

let activeCipher: FieldCipher | null = null;

export function setFieldCipher(cipher: FieldCipher | null): void {
  activeCipher = cipher;
}

export function getFieldCipher(): FieldCipher | null {
  return activeCipher;
}

export function fieldEncryptionEnabled(): boolean {
  return activeCipher !== null;
}

/** Solo para tests: deja el registro como al arrancar el proceso. */
export function resetFieldCrypto(): void {
  activeCipher = null;
}

// --- Transformación a nivel valor/fila --------------------------------------

/**
 * Sella un valor de una columna sensible. `undefined`/`null`/`''` pasan tal
 * cual (no hay nada que proteger y no se quiere llenar la base de sobres
 * vacíos). Idempotente: un valor ya sellado no se vuelve a sellar.
 */
export function sealColumnValue(table: string, column: string, value: unknown): unknown {
  const cipher = activeCipher;
  if (!cipher) return value;
  if (typeof value !== 'string' || value === '') return value;
  if (isSealed(value)) return value;
  return cipher.seal(value, aadFor(table, column));
}

/**
 * Abre un valor de una columna sensible. Si no es un sobre, se devuelve igual
 * (filas escritas antes de este hito). Si es un sobre y no hay llave, lanza
 * `NO_KEY`: el llamador decide (la UI degrada, el push aborta).
 */
export function openColumnValue(table: string, column: string, value: unknown): unknown {
  if (!isSealed(value)) return value;
  const cipher = activeCipher;
  if (!cipher) {
    throw new FieldCryptoError(
      'NO_KEY',
      `hay datos cifrados en ${table}.${column} pero no hay llave instalada`,
    );
  }
  return cipher.open(value, aadFor(table, column));
}

export function sensitiveColumnsOf(table: string): readonly string[] {
  return SENSITIVE_COLUMNS[table] ?? [];
}

/** Copia de la fila con las columnas sensibles selladas. */
export function sealRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  if (!activeCipher) return row;
  const columns = sensitiveColumnsOf(table);
  if (columns.length === 0) return row;
  let out: Record<string, unknown> | null = null;
  for (const column of columns) {
    if (!(column in row)) continue;
    const sealed = sealColumnValue(table, column, row[column]);
    if (sealed !== row[column]) {
      out = out ?? { ...row };
      out[column] = sealed;
    }
  }
  return out ?? row;
}

/** Copia de la fila con las columnas sensibles abiertas (para empujar). */
export function openRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  const columns = sensitiveColumnsOf(table);
  if (columns.length === 0) return row;
  let out: Record<string, unknown> | null = null;
  for (const column of columns) {
    if (!(column in row)) continue;
    const opened = openColumnValue(table, column, row[column]);
    if (opened !== row[column]) {
      out = out ?? { ...row };
      out[column] = opened;
    }
  }
  return out ?? row;
}
