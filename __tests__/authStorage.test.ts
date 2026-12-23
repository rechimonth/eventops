import fs from 'fs';
import path from 'path';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@supabase/supabase-js';
import {
  AUTH_STORAGE_PREFIX,
  authStorageKey,
  createAuthStorage,
  supabaseAuthOptions,
} from '../src/lib/authStorage';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 49: la sesión debe sobrevivir al cierre de la app. El caso real es que
// GoTrue, sin `auth.storage` en React Native (no hay localStorage), guarda el
// token en memoria. Estos tests fijan las dos mitades: el adaptador no rompe la
// app cuando el almacén falla, y un cliente Supabase REAL recupera la sesión de
// un proceso anterior a partir de lo persistido.

const PROJECT_URL = 'https://abcdefghijklmnop.supabase.co';
const USER_ID = '11111111-1111-4111-8111-111111111111';

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value))
    .toString('base64')
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function sessionFor(userId = USER_ID, secondsLeft = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const accessToken = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
    sub: userId,
    aud: 'authenticated',
    role: 'authenticated',
    email: 'persona@eventops.test',
    iat: now,
    exp: now + secondsLeft,
  })}.firma`;
  return {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: secondsLeft,
    expires_at: now + secondsLeft,
    refresh_token: 'refresh-1',
    user: {
      id: userId,
      aud: 'authenticated',
      role: 'authenticated',
      email: 'persona@eventops.test',
    },
  };
}

/** GoTrue nombra la clave `sb-<ref>-auth-token` (ref = primer label del host). */
function storageKeyFor(url: string): string {
  return `sb-${new URL(url).host.replace(/\..*$/, '')}-auth-token`;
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

function failingStore(op: 'getItem' | 'setItem' | 'removeItem') {
  const ok = async () => undefined;
  return {
    getItem: op === 'getItem' ? async () => { throw new Error('disco ilegible'); } : async () => null,
    setItem: op === 'setItem' ? async () => { throw new Error('disco lleno'); } : ok,
    removeItem: op === 'removeItem' ? async () => { throw new Error('disco bloqueado'); } : ok,
  } as any;
}

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.restoreAllMocks();
});

describe('authStorage — adaptador', () => {
  it('prefija las claves para no mezclarse con el resto del almacenamiento', () => {
    expect(authStorageKey('sb-x-auth-token')).toBe(`${AUTH_STORAGE_PREFIX}/sb-x-auth-token`);
  });

  it('round-trip de escritura, lectura y borrado', async () => {
    const store = memoryStore();
    const storage = createAuthStorage(store);

    await storage.setItem('sb-demo-auth-token', '{"access_token":"x"}');
    expect(await storage.getItem('sb-demo-auth-token')).toBe('{"access_token":"x"}');
    await storage.removeItem('sb-demo-auth-token');
    expect(await storage.getItem('sb-demo-auth-token')).toBeNull();
    expect(store.calls).toEqual([
      'set:@eventops/auth/sb-demo-auth-token',
      'get:@eventops/auth/sb-demo-auth-token',
      'del:@eventops/auth/sb-demo-auth-token',
      'get:@eventops/auth/sb-demo-auth-token',
    ]);
  });

  it('clave inexistente devuelve null (el usuario vuelve a loguearse, sin excepción)', async () => {
    const storage = createAuthStorage(memoryStore());
    await expect(storage.getItem('sb-nadie-auth-token')).resolves.toBeNull();
  });

  it('una lectura que falla no rompe el arranque y avisa', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storage = createAuthStorage(failingStore('getItem'));

    await expect(storage.getItem('sb-x-auth-token')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('leer');
  });

  it('una escritura que falla no lanza: la sesión dura lo que dure el proceso', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storage = createAuthStorage(failingStore('setItem'));

    await expect(storage.setItem('sb-x-auth-token', 'valor')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('persistir');
  });

  it('un borrado que falla no lanza', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storage = createAuthStorage(failingStore('removeItem'));

    await expect(storage.removeItem('sb-x-auth-token')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('los avisos nunca incluyen el valor almacenado (lleva tokens)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const secret = 'eyJhbGciOiJIUzI1NiJ9.TOKEN-SECRETO.firma';
    const storage = createAuthStorage(failingStore('setItem'));

    await storage.setItem('sb-x-auth-token', secret);

    const logged = warn.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('TOKEN-SECRETO');
  });

  it('el almacén por defecto es AsyncStorage (prefijado)', async () => {
    const storage = createAuthStorage();
    await storage.setItem('sb-demo-auth-token', 'persistido');

    expect(await AsyncStorage.getItem('@eventops/auth/sb-demo-auth-token')).toBe('persistido');
    await expect(storage.getItem('sb-demo-auth-token')).resolves.toBe('persistido');
  });
});

describe('supabaseAuthOptions — configuración', () => {
  it('persiste la sesión, refresca el token y no busca sesión en la URL', () => {
    const options = supabaseAuthOptions(memoryStore());
    expect(options.persistSession).toBe(true);
    expect(options.autoRefreshToken).toBe(true);
    expect(options.detectSessionInUrl).toBe(false);
    expect(typeof options.storage.getItem).toBe('function');
  });

  it('el cliente real (src/lib/supabase.ts) cablea supabaseAuthOptions()', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'supabase.ts'), 'utf8');
    expect(source).toMatch(/auth:\s*supabaseAuthOptions\(\)/);
    expect(source).not.toMatch(/auth:\s*\{\s*persistSession/);
  });
});

describe('supabase-js real — la sesión sobrevive al reinicio', () => {
  const authOptions = (store: any) => ({
    ...supabaseAuthOptions(store),
    autoRefreshToken: false,
  });

  it('un cliente nuevo recupera la sesión que dejó el proceso anterior', async () => {
    const key = storageKeyFor(PROJECT_URL);
    const session = sessionFor();
    const store = memoryStore({ [authStorageKey(key)]: JSON.stringify(session) });

    const restarted = createClient(PROJECT_URL, 'anon-key', { auth: authOptions(store) });
    const { data, error } = await restarted.auth.getSession();

    expect(error).toBeNull();
    expect(data.session?.user.id).toBe(USER_ID);
    expect(data.session?.access_token).toBe(session.access_token);
  });

  it('control negativo: sin `storage`, GoTrue usa memoria y pierde la sesión al reiniciar', async () => {
    const key = storageKeyFor(PROJECT_URL);
    const store = memoryStore({ [authStorageKey(key)]: JSON.stringify(sessionFor()) });

    // Se siembra el almacén, pero el cliente no lo conoce: es el bug que HITO 49
    // corrige (sin localStorage en React Native, GoTrue cae a memoria).
    const restarted = createClient(PROJECT_URL, 'anon-key', {
      auth: { persistSession: true, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data } = await restarted.auth.getSession();

    expect(store.data.size).toBe(1);
    expect(data.session).toBeNull();
  });

  it('una clave con otro prefijo no se lee: el espacio está aislado', async () => {
    const key = storageKeyFor(PROJECT_URL);
    const store = memoryStore({ [key]: JSON.stringify(sessionFor()) });

    const restarted = createClient(PROJECT_URL, 'anon-key', { auth: authOptions(store) });
    const { data } = await restarted.auth.getSession();

    expect(data.session).toBeNull();
  });
});
