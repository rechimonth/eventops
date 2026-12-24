// HITO 50: cifrado en reposo de la sesión de Supabase.
//
// HITO 49 dio persistencia, pero guardaba el token en AsyncStorage EN CLARO
// (sandbox del SO, legible por backups/adb/root). Acá se mueve la sesión al
// almacén cifrado del sistema operativo (Keychain/Keystore vía
// expo-secure-store).
//
// Dos restricciones reales de SecureStore obligan al diseño:
//   1. Claves: solo `[A-Za-z0-9._-]`. Las claves de GoTrue llevan `@` y `/`
//      (`@eventops/auth/sb-<ref>-auth-token`), así que se codifican (hex de
//      cada code unit) antes de tocar el almacén.
//   2. Valor: límite de 2048 bytes por entrada. Una sesión de Supabase lo
//      supera con holgura (JWT + refresh_token + user). Se trocea por tamaño
//      UTF-8 y se guarda un índice al final ("commit"): si el proceso muere a
//      mitad de escritura, el índice no existe y la lectura falla cerrada
//      (se pide login) en vez de devolver un JSON truncado.
//
// Nunca se registra el VALOR (lleva tokens): los avisos solo dicen la
// operación y el mensaje de error.

import AsyncStorage from '@react-native-async-storage/async-storage';

export interface AsyncKeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Subconjunto de `expo-secure-store` que se usa (inyectable en tests). */
export interface SecureKVStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

/** Límite documentado de SecureStore; el trozo se queda por debajo. */
export const SECURE_VALUE_LIMIT_BYTES = 2048;
export const SECURE_CHUNK_BYTES = 1800;
/** Tope defensivo: una sesión real ocupa 2–3 trozos; 64 evita bucles absurdos. */
export const MAX_CHUNKS = 64;

const META_VERSION = 'v1';
const META_PATTERN = /^v1:(\d+)$/;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) as number;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * Codificación determinista y libre de colisiones a un alfabeto válido para
 * SecureStore. `@eventops/auth/x` → `e.004000650076...` (4 hex por code unit).
 */
export function secureKeyFor(key: string): string {
  let out = 'e.';
  for (let i = 0; i < key.length; i += 1) {
    out += key.charCodeAt(i).toString(16).padStart(4, '0');
  }
  return out;
}

/** Trocea por bytes UTF-8 (no por unidades UTF-16) sin partir code points. */
export function chunkString(value: string, limitBytes = SECURE_CHUNK_BYTES): string[] {
  if (!Number.isInteger(limitBytes) || limitBytes <= 0) {
    throw new RangeError('tamaño de trozo inválido');
  }
  const chunks: string[] = [];
  let current = '';
  let bytes = 0;
  for (const ch of value) {
    const size = utf8ByteLength(ch);
    if (current && bytes + size > limitBytes) {
      chunks.push(current);
      current = '';
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  if (current !== '' || chunks.length === 0) chunks.push(current);
  return chunks;
}

interface SecureSessionOptions {
  /** Almacén en claro previo (HITO 49), para migrar sin desloguear. */
  legacy?: AsyncKeyValueStore;
}

/**
 * `AsyncKeyValueStore` respaldado por SecureStore con troceado. Las claves que
 * recibe ya vienen prefijadas por `createAuthStorage`.
 */
export function createSecureSessionStore(
  secure: SecureKVStore,
  options: SecureSessionOptions = {},
): AsyncKeyValueStore {
  const { legacy } = options;

  async function readMeta(base: string): Promise<number | null> {
    const raw = await secure.getItemAsync(base);
    if (raw === null) return null;
    const match = META_PATTERN.exec(raw);
    if (!match) {
      console.warn('[auth] índice de sesión corrupto: se ignora y se pide login');
      return null;
    }
    const count = Number(match[1]);
    if (!Number.isInteger(count) || count <= 0 || count > MAX_CHUNKS) {
      console.warn('[auth] índice de sesión fuera de rango: se ignora');
      return null;
    }
    return count;
  }

  async function writeSession(prefixedKey: string, value: string): Promise<void> {
    const base = secureKeyFor(prefixedKey);
    const previous = await readMeta(base).catch(() => null);
    const chunks = chunkString(value);

    // Los trozos van primero; el índice se escribe al final (commit).
    for (let i = 0; i < chunks.length; i += 1) {
      await secure.setItemAsync(`${base}.${i}`, chunks[i]);
    }
    await secure.setItemAsync(base, `${META_VERSION}:${chunks.length}`);

    // Si la sesión nueva es más corta, borra trozos huérfanos del valor viejo.
    if (previous !== null && previous > chunks.length) {
      for (let i = chunks.length; i < previous; i += 1) {
        await secure.deleteItemAsync(`${base}.${i}`);
      }
    }

    if (legacy) {
      try {
        await legacy.removeItem(prefixedKey);
      } catch (error) {
        console.warn(`[auth] no se pudo borrar la sesión en claro vieja: ${messageOf(error)}`);
      }
    }
  }

  async function migrateLegacy(prefixedKey: string): Promise<string | null> {
    if (!legacy) return null;
    let value: string | null;
    try {
      value = await legacy.getItem(prefixedKey);
    } catch (error) {
      console.warn(`[auth] no se pudo leer la sesión en claro vieja: ${messageOf(error)}`);
      return null;
    }
    if (value === null) return null;
    // Si la escritura cifrada falla, el valor sigue en claro: no se pierde la
    // sesión igual, y el próximo arranque reintenta.
    try {
      await writeSession(prefixedKey, value);
    } catch (error) {
      console.warn(`[auth] no se pudo migrar la sesión a cifrado: ${messageOf(error)}`);
    }
    return value;
  }

  return {
    async getItem(prefixedKey) {
      const base = secureKeyFor(prefixedKey);
      let count = await readMeta(base);
      if (count === null) return migrateLegacy(prefixedKey);

      const parts: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const part = await secure.getItemAsync(`${base}.${i}`);
        if (part === null) {
          console.warn('[auth] sesión cifrada incompleta: se descarta (fail closed)');
          return null;
        }
        parts.push(part);
      }
      return parts.join('');
    },

    async setItem(prefixedKey, value) {
      await writeSession(prefixedKey, value);
    },

    async removeItem(prefixedKey) {
      const base = secureKeyFor(prefixedKey);
      let count: number | null = null;
      try {
        count = await readMeta(base);
      } catch (error) {
        console.warn(`[auth] no se pudo leer el índice antes de borrar: ${messageOf(error)}`);
      }
      // El índice se borra PRIMERO: un borrado a medias deja trozos huérfanos
      // inalcanzables, nunca una sesión parcial que se pueda reconstruir.
      await secure.deleteItemAsync(base);
      if (count !== null) {
        for (let i = 0; i < count; i += 1) {
          await secure.deleteItemAsync(`${base}.${i}`);
        }
      }
      if (legacy) {
        try {
          await legacy.removeItem(prefixedKey);
        } catch (error) {
          console.warn(`[auth] no se pudo borrar la sesión en claro vieja: ${messageOf(error)}`);
        }
      }
    },
  };
}

/**
 * Resuelve expo-secure-store sin importarlo en el arranque: en Jest/navegador
 * el módulo nativo no existe y un import estático rompería el bundle.
 */
export function resolveSecureStore(): SecureKVStore | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('expo-secure-store') as Partial<SecureKVStore>;
    if (
      typeof mod?.getItemAsync === 'function' &&
      typeof mod?.setItemAsync === 'function' &&
      typeof mod?.deleteItemAsync === 'function'
    ) {
      return mod as SecureKVStore;
    }
    return null;
  } catch {
    return null;
  }
}

interface SessionStoreOptions extends SecureSessionOptions {
  /** Store cifrado; `null` fuerza el fallback (web, Expo Go sin módulo). */
  secure?: SecureKVStore | null;
  /** Almacén en claro de reserva cuando no hay cifrado disponible. */
  fallback?: AsyncKeyValueStore;
}

/**
 * Store de sesión por defecto: cifrado cuando el dispositivo lo ofrece; si no,
 * cae a AsyncStorage EN CLARO avisando una vez (la app sigue funcionando).
 */
export function createSessionStore(options: SessionStoreOptions = {}): AsyncKeyValueStore {
  const fallback = options.fallback ?? AsyncStorage;
  const secure = options.secure === undefined ? resolveSecureStore() : options.secure;

  if (!secure) {
    console.warn(
      '[auth] SecureStore no disponible: la sesión se guarda SIN cifrar (fallback).',
    );
    return fallback;
  }
  return createSecureSessionStore(secure, { legacy: options.legacy ?? AsyncStorage });
}
