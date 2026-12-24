// HITO 49: la sesión de Supabase debe sobrevivir al cierre de la app.
//
// `createClient` sin `auth.storage` usa `localStorage` y, si no existe
// (React Native no lo tiene), cae a un almacén EN MEMORIA
// (`memoryLocalStorageAdapter`). Consecuencia real: al matar la app el usuario
// quedaba deslogueado, no podía abrir el evento sin red y el pull en segundo
// plano jamás tendría sesión. Acá se le entrega AsyncStorage a GoTrue.
//
// Claves: se prefijan para poder auditar/limpiar este espacio sin tocar el
// resto del almacenamiento de la app. No forma parte de `TENANT_STORAGE_KEYS`:
// la sesión pertenece al dispositivo y la reescribe el propio `signIn`/`signOut`
// de Supabase; borrarla durante la purga de inquilino destruiría la sesión
// nueva que se acaba de establecer.
//
// Nunca se registra el VALOR almacenado (lleva tokens). Solo la operación y el
// mensaje de error.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { createSessionStore } from './secureSessionStorage';

export const AUTH_STORAGE_PREFIX = '@eventops/auth';

export interface AsyncKeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface AuthStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export function authStorageKey(key: string): string {
  return `${AUTH_STORAGE_PREFIX}/${key}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Adaptador para `auth.storage`. Los fallos no rompen la app: sin lectura se
 * pide login de nuevo (fail closed), y sin escritura la sesión dura lo que dure
 * el proceso. Un almacén que lanza no debe tumbar el arranque.
 */
export function createAuthStorage(store: AsyncKeyValueStore = AsyncStorage): AuthStorage {
  return {
    async getItem(key) {
      try {
        return await store.getItem(authStorageKey(key));
      } catch (error) {
        console.warn(`[auth] no se pudo leer la sesión persistida: ${messageOf(error)}`);
        return null;
      }
    },
    async setItem(key, value) {
      try {
        await store.setItem(authStorageKey(key), value);
      } catch (error) {
        console.warn(`[auth] no se pudo persistir la sesión: ${messageOf(error)}`);
      }
    },
    async removeItem(key) {
      try {
        await store.removeItem(authStorageKey(key));
      } catch (error) {
        console.warn(`[auth] no se pudo borrar la sesión persistida: ${messageOf(error)}`);
      }
    },
  };
}

/**
 * Opciones de autenticación del cliente Supabase. `detectSessionInUrl` se apaga
 * porque en nativo no hay URL de callback; dejarlo activo provoca lecturas
 * inútiles del deep link al arrancar.
 *
 * Sin `store` explícito se usa el almacén CIFRADO del dispositivo
 * (`createSessionStore`, HITO 50) con migración del token en claro de HITO 49.
 * Un `store` explícito se respeta tal cual (tests y plataformas sin SecureStore).
 */
export function supabaseAuthOptions(store?: AsyncKeyValueStore) {
  const backend = store ?? createSessionStore();
  return {
    storage: createAuthStorage(backend),
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
  };
}
