import fs from 'fs';
import path from 'path';
import { createClient } from '@supabase/supabase-js';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  MAX_CHUNKS,
  SECURE_CHUNK_BYTES,
  SECURE_VALUE_LIMIT_BYTES,
  chunkString,
  createSecureSessionStore,
  createSessionStore,
  resolveSecureStore,
  secureKeyFor,
  type SecureKVStore,
} from '../src/lib/secureSessionStorage';
import { authStorageKey, createAuthStorage, supabaseAuthOptions } from '../src/lib/authStorage';

// HITO 50: la sesión persistida no puede quedar en claro. Estos tests fijan las
// tres garantías que importan: (1) el valor real se trocea bajo el límite de
// SecureStore y se recompone byte a byte, (2) una escritura/lectura a medias
// FALLA CERRADA (nunca se devuelve una sesión parcial), (3) el token en claro de
// HITO 49 se migra sin desloguear y se borra del almacén sin cifrar.

interface FakeSecure extends SecureKVStore {
  data: Map<string, string>;
  order: string[];
}

function fakeSecure(initial: Record<string, string> = {}): FakeSecure {
  const data = new Map(Object.entries(initial));
  const order: string[] = [];
  return {
    data,
    order,
    async getItemAsync(key) {
      order.push(`get:${key}`);
      return data.has(key) ? (data.get(key) as string) : null;
    },
    async setItemAsync(key, value) {
      order.push(`set:${key}`);
      data.set(key, value);
    },
    async deleteItemAsync(key) {
      order.push(`del:${key}`);
      data.delete(key);
    },
  };
}

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const calls: string[] = [];
  return {
    data,
    calls,
    async getItem(key: string) {
      calls.push(`get:${key}`);
      return data.has(key) ? (data.get(key) as string) : null;
    },
    async setItem(key: string, value: string) {
      calls.push(`set:${key}`);
      data.set(key, value);
    },
    async removeItem(key: string) {
      calls.push(`del:${key}`);
      data.delete(key);
    },
  };
}

const KEY = '@eventops/auth/sb-demo-auth-token';

function bigSession(extra = 4000) {
  return JSON.stringify({
    access_token: `eyJhbGciOiJIUzI1NiJ9.${'A'.repeat(extra)}.firma`,
    refresh_token: 'refresh-token-largo',
    user: { id: '11111111-1111-4111-8111-111111111111', email: 'persona@eventops.test' },
  });
}

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.restoreAllMocks();
});

describe('chunkString — troceado por bytes UTF-8', () => {
  it('parte un valor grande en trozos bajo el límite y lo recompone exacto', () => {
    const value = bigSession(5000);
    const chunks = chunkString(value);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(SECURE_CHUNK_BYTES);
    }
    expect(chunks.join('')).toBe(value);
  });

  it('no parte code points multibyte (emoji/acentos)', () => {
    const value = 'ñ'.repeat(1000) + '🎉'.repeat(500);
    const chunks = chunkString(value, 100);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(100);
      expect(chunk).not.toContain('\uFFFD');
    }
    expect(chunks.join('')).toBe(value);
  });

  it('un valor vacío produce un único trozo vacío', () => {
    expect(chunkString('')).toEqual(['']);
  });

  it('rechaza un tamaño de trozo inválido', () => {
    expect(() => chunkString('x', 0)).toThrow(RangeError);
    expect(() => chunkString('x', -1)).toThrow(RangeError);
  });
});

describe('secureKeyFor — alfabeto válido de SecureStore', () => {
  it('codifica claves con @ y / a [A-Za-z0-9._-] sin colisiones', () => {
    const a = secureKeyFor('@eventops/auth/sb-a-auth-token');
    const b = secureKeyFor('@eventops/auth/sb-b-auth-token');
    expect(a).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(a).not.toBe(b);
    expect(secureKeyFor('@eventops/auth/sb-a-auth-token')).toBe(a);
  });
});

describe('createSecureSessionStore — round-trip y límites', () => {
  it('guarda y recupera una sesión de varios KB sin pasar el límite por entrada', async () => {
    const secure = fakeSecure();
    const store = createSecureSessionStore(secure);
    const value = bigSession(5000);

    await store.setItem(KEY, value);
    await expect(store.getItem(KEY)).resolves.toBe(value);

    for (const stored of secure.data.values()) {
      expect(Buffer.byteLength(stored, 'utf8')).toBeLessThanOrEqual(SECURE_VALUE_LIMIT_BYTES);
    }
  });

  it('escribe los trozos antes que el índice (commit al final)', async () => {
    const secure = fakeSecure();
    const store = createSecureSessionStore(secure);
    await store.setItem(KEY, bigSession(4000));

    const base = secureKeyFor(KEY);
    const indexPos = secure.order.indexOf(`set:${base}`);
    const chunkPositions = secure.order
      .map((op, i) => (op.startsWith(`set:${base}.`) ? i : -1))
      .filter((i) => i >= 0);
    expect(indexPos).toBeGreaterThan(Math.max(...chunkPositions));
  });

  it('falla cerrada si falta un trozo (nunca devuelve una sesión parcial)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const secure = fakeSecure();
    const store = createSecureSessionStore(secure);
    await store.setItem(KEY, bigSession(5000));

    const base = secureKeyFor(KEY);
    secure.data.delete(`${base}.1`);

    await expect(store.getItem(KEY)).resolves.toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it('falla cerrada si el índice está corrupto o fuera de rango', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const base = secureKeyFor(KEY);

    for (const bad of ['basura', 'v1:0', `v1:${MAX_CHUNKS + 1}`, 'v1:abc']) {
      const secure = fakeSecure({ [base]: bad });
      const store = createSecureSessionStore(secure);
      await expect(store.getItem(KEY)).resolves.toBeNull();
    }
  });

  it('si la escritura del índice falla, no queda una sesión legible', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const base = secureKeyFor(KEY);
    const secure = fakeSecure();
    const original = secure.setItemAsync.bind(secure);
    secure.setItemAsync = async (key, value) => {
      if (key === base) throw new Error('disco lleno');
      return original(key, value);
    };
    const store = createSecureSessionStore(secure);

    await expect(store.setItem(KEY, bigSession(5000))).rejects.toThrow('disco lleno');
    await expect(store.getItem(KEY)).resolves.toBeNull();
  });

  it('al reescribir una sesión más corta borra los trozos huérfanos', async () => {
    const secure = fakeSecure();
    const store = createSecureSessionStore(secure);
    const base = secureKeyFor(KEY);

    await store.setItem(KEY, bigSession(5000));
    const before = [...secure.data.keys()].filter((k) => k.startsWith(`${base}.`));
    expect(before.length).toBeGreaterThan(1);

    await store.setItem(KEY, '{"access_token":"corta"}');
    const after = [...secure.data.keys()].filter((k) => k.startsWith(`${base}.`));
    expect(after).toEqual([`${base}.0`]);
    await expect(store.getItem(KEY)).resolves.toBe('{"access_token":"corta"}');
  });

  it('removeItem borra el índice primero y deja de devolver la sesión', async () => {
    const secure = fakeSecure();
    const store = createSecureSessionStore(secure);
    const base = secureKeyFor(KEY);
    await store.setItem(KEY, bigSession(5000));
    secure.order.length = 0;

    await store.removeItem(KEY);
    const indexPos = secure.order.indexOf(`del:${base}`);
    const firstChunkPos = secure.order.indexOf(`del:${base}.0`);
    expect(indexPos).toBeGreaterThanOrEqual(0);
    expect(firstChunkPos).toBeGreaterThan(indexPos);
    await expect(store.getItem(KEY)).resolves.toBeNull();
  });
});

describe('migración del token en claro de HITO 49', () => {
  it('lee la sesión vieja, la cifra y borra la copia sin cifrar', async () => {
    const secure = fakeSecure();
    const legacy = memoryStore({ [KEY]: bigSession(3000) });
    const store = createSecureSessionStore(secure, { legacy });

    await expect(store.getItem(KEY)).resolves.toBe(bigSession(3000));
    expect(legacy.data.has(KEY)).toBe(false);
    // Ya está cifrada: una segunda lectura no vuelve al almacén en claro.
    legacy.calls.length = 0;
    await expect(store.getItem(KEY)).resolves.toBe(bigSession(3000));
    expect(legacy.calls).toEqual([]);
  });

  it('si cifrar falla, la sesión sigue usable y no se borra el original', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const secure = fakeSecure();
    const base = secureKeyFor(KEY);
    secure.setItemAsync = async (key) => {
      if (key === base) throw new Error('sin espacio');
    };
    const legacy = memoryStore({ [KEY]: '{"access_token":"viva"}' });
    const store = createSecureSessionStore(secure, { legacy });

    await expect(store.getItem(KEY)).resolves.toBe('{"access_token":"viva"}');
    expect(legacy.data.get(KEY)).toBe('{"access_token":"viva"}');
  });

  it('sin sesión vieja devuelve null (pide login, no inventa)', async () => {
    const store = createSecureSessionStore(fakeSecure(), { legacy: memoryStore() });
    await expect(store.getItem(KEY)).resolves.toBeNull();
  });
});

describe('createSessionStore — selección de backend', () => {
  it('usa SecureStore cuando está disponible', async () => {
    const secure = fakeSecure();
    const store = createSessionStore({ secure, fallback: memoryStore() });
    await store.setItem(KEY, 'x');
    expect(secure.data.size).toBeGreaterThan(0);
  });

  it('sin SecureStore cae al fallback y avisa (no oculta el downgrade)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fallback = memoryStore();
    const store = createSessionStore({ secure: null, fallback });

    await store.setItem(KEY, 'en-claro');
    expect(fallback.data.get(KEY)).toBe('en-claro');
    expect(String(warn.mock.calls[warn.mock.calls.length - 1][0])).toContain('SIN cifrar');
  });
});

describe('authStorage sobre SecureStore — sin fugas en logs', () => {
  it('un fallo de escritura cifrada no incluye el token en el aviso', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const base = secureKeyFor(authStorageKey('sb-x-auth-token'));
    const secure = fakeSecure();
    secure.setItemAsync = async (key) => {
      if (key === base) throw new Error('keystore bloqueado');
    };
    const storage = createAuthStorage(createSecureSessionStore(secure));
    const secret = 'eyJhbGciOiJIUzI1NiJ9.TOKEN-SECRETO.firma';

    await storage.setItem('sb-x-auth-token', secret);

    const logged = warn.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('TOKEN-SECRETO');
  });
});

describe('resolveSecureStore — arranque seguro', () => {
  it('nunca lanza y devuelve null o un store con la interfaz completa', () => {
    const resolved = resolveSecureStore();
    if (resolved !== null) {
      expect(typeof resolved.getItemAsync).toBe('function');
      expect(typeof resolved.setItemAsync).toBe('function');
      expect(typeof resolved.deleteItemAsync).toBe('function');
    }
  });
});

describe('supabase-js real — recupera la sesión cifrada tras reiniciar', () => {
  const PROJECT_URL = 'https://abcdefghijklmnop.supabase.co';
  const USER_ID = '11111111-1111-4111-8111-111111111111';
  const gostoreKey = 'sb-abcdefghijklmnop-auth-token';

  function sessionFor() {
    const now = Math.floor(Date.now() / 1000);
    const b64url = (v: unknown) =>
      Buffer.from(JSON.stringify(v)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    const access = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
      sub: USER_ID, aud: 'authenticated', role: 'authenticated', exp: now + 3600,
    })}.firma`;
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: now + 3600,
      refresh_token: 'refresh-1',
      user: { id: USER_ID, aud: 'authenticated', role: 'authenticated', email: 'p@eventops.test' },
    };
  }

  it('el cliente lee la sesión que dejó en el almacén cifrado el proceso anterior', async () => {
    const secure = fakeSecure();
    const sessionStore = createSecureSessionStore(secure);
    // Se siembra a través del MISMO adaptador que usa el cliente (prefijo incluido).
    await createAuthStorage(sessionStore).setItem(gostoreKey, JSON.stringify(sessionFor()));

    const client = createClient(PROJECT_URL, 'anon-key', {
      auth: { ...supabaseAuthOptions(sessionStore), autoRefreshToken: false },
    });
    const { data } = await client.auth.getSession();

    expect(data.session?.user.id).toBe(USER_ID);
    // En claro no quedó nada: ni la clave GoTrue cruda ni la prefijada.
    expect(secure.data.has(gostoreKey)).toBe(false);
  });

  it('no deja la sesión en el almacén SIN cifrar (AsyncStorage)', async () => {
    const secure = fakeSecure();
    const sessionStore = createSecureSessionStore(secure);
    const session = sessionFor();
    await sessionStore.setItem(authStorageKey(gostoreKey), JSON.stringify(session));

    const keys = await AsyncStorage.getAllKeys();
    expect(keys.some((k) => k.includes(gostoreKey))).toBe(false);
    // Tampoco se guarda bajo la clave GoTrue cruda: el espacio está codificado.
    expect(secure.data.has(gostoreKey)).toBe(false);
  });
});

describe('contrato estático', () => {
  it('supabase.ts sigue cableando supabaseAuthOptions()', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'supabase.ts'), 'utf8');
    expect(source).toMatch(/auth:\s*supabaseAuthOptions\(\)/);
  });

  it('authStorage usa el store de sesión cifrado', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'authStorage.ts'), 'utf8');
    expect(source).toMatch(/from '\.\/secureSessionStorage'/);
    expect(source).toMatch(/createSessionStore\(\)/);
  });

  it('el cliente móvil no incorpora service_role', () => {
    const libDir = path.join(__dirname, '..', 'src', 'lib');
    for (const file of fs.readdirSync(libDir)) {
      const source = fs.readFileSync(path.join(libDir, file), 'utf8');
      // Uso real de la clave de servicio, no una mención en un comentario.
      expect(source).not.toMatch(/SUPABASE_SERVICE_ROLE_KEY/);
      expect(source).not.toMatch(/SERVICE_ROLE_KEY/);
    }
  });
});
