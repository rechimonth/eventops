// HITO 44: aislamiento de datos locales cuando cambia el usuario del dispositivo.
//
// RLS protege el servidor, pero el almacenamiento local (SQLite/WatermelonDB) y
// las colas offline viven en el mismo teléfono. Si A cierra sesión y B entra en
// el mismo dispositivo, B heredaba los eventos, invitados y la cola de envío de
// A: podía leerlos sin conexión y hasta empujar operaciones de A bajo su sesión.
//
// Regla:
//   * mismo usuario (o nadie autenticado) -> no se toca nada (offline-first).
//   * primer login en el dispositivo      -> se recuerda el usuario, sin borrar.
//   * usuario DISTINTO                    -> se purga el rastro del anterior
//     (base local + colas + caché + invitación pendiente) ANTES de exponer la
//     sesión nueva.
//
// El borrado es idempotente y se hace antes de `setSession`, así la UI nunca
// renderiza datos del inquilino anterior. No se borra al cerrar sesión: quien
// vuelve con el mismo usuario conserva su caché y sus cambios sin subir.
//
// HITO 109: la decisión sólo es segura si el marcador se puede LEER y ESCRIBIR.
// Antes, las dependencias de producción tragaban ambos errores y los convertían
// en `null`/silencio: un `getItem` fallido se leía como "primer login" y el
// inquilino nuevo ADOPTABA la base y las colas del anterior — la fuga exacta
// que este módulo existe para impedir. Peor: `AuthProvider` ya falla cerrado
// cuando `applyTenantTransition` lanza, así que esa rama era inalcanzable para
// los dos fallos que deciden el aislamiento. Ahora cualquier paso que no se
// pueda completar se propaga como `TenantIsolationError` y la sesión no se
// expone: es preferible negar el login a mostrar (o destruir) datos de otro.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { RETRY_QUEUE_KEY, RETRY_DEAD_KEY } from '../sync/RetryQueue';
import { MEMBERS_OUTBOX_KEY, MEMBERS_OUTBOX_DEAD_KEY } from '../lib/membersOutbox';
import { PENDING_INVITE_KEY } from '../lib/pendingInvite';
import { MEMBERS_CACHE_PREFIX } from '../lib/membersCache';
import { LAST_SYNC_KEY } from '../sync/lastSync';
import { CONFLICTS_KEY } from '../sync/conflicts';
import { REJECTED_KEY } from '../sync/rejectedRows';
import { LOGOUT_REPORT_KEY } from '../auth/logoutReport';
import { DEVICE_USER_KEY } from '../auth/deviceIdentity';

/** Marcador de «quién adoptó este dispositivo». Vive en `deviceIdentity` para
 * que módulos sin base local (el login) puedan leerlo; se reexporta acá porque
 * es este módulo el que lo escribe durante la transición de inquilino. */
export const LAST_USER_KEY = DEVICE_USER_KEY;

/** Claves exactas que pertenecen a un inquilino y no deben sobrevivir a otro. */
export const TENANT_STORAGE_KEYS: readonly string[] = [
  RETRY_QUEUE_KEY,
  RETRY_DEAD_KEY,
  MEMBERS_OUTBOX_KEY,
  MEMBERS_OUTBOX_DEAD_KEY,
  PENDING_INVITE_KEY,
  LAST_SYNC_KEY,
  CONFLICTS_KEY,
  REJECTED_KEY,
  // HITO 112: cuenta los cambios sin enviar de UNA persona; se lo mostraba el
  // login a quien abriera el dispositivo después.
  LOGOUT_REPORT_KEY,
];

/**
 * Claves `@eventops/…` que NO son de inquilino y sobreviven a la purga a
 * propósito. Cada una necesita una razón, y
 * `__tests__/storageKeyInventory.test.ts` exige que toda clave `@eventops/…`
 * que exista en el código esté declarada acá o en las listas de inquilino: una
 * clave nueva sin clasificar rompe la suite en vez de filtrarse en silencio.
 */
export const DEVICE_SCOPED_STORAGE_KEYS: ReadonlyArray<{ key: string; reason: string }> = [
  {
    key: LAST_USER_KEY,
    reason: 'define el inquilino; purgarlo borraría la decisión que dispara la purga',
  },
  {
    key: '@eventops/auth',
    reason: 'sesión de Supabase: pertenece al dispositivo y la reescribe signIn/signOut',
  },
  {
    key: '@eventops/db-sealed-v1',
    reason: 'bandera de instalación: el sellado de PII ya corrió sobre esta base',
  },
  {
    key: '@eventops/db-field-key-v1',
    reason: 'puntero a la llave de cifrado de campos, guardada en SecureStore',
  },
  {
    key: '@eventops/background-pull/last-run',
    reason: 'throttle de una tarea programada; no describe datos ni se muestra al usuario',
  },
];

/** Claves por evento (`.../members-cache/<eventId>`): se borran por prefijo. */
export const TENANT_STORAGE_PREFIXES: readonly string[] = [MEMBERS_CACHE_PREFIX];

export type TenantAction = 'adopt' | 'keep' | 'wipe';

/**
 * El aislamiento local no se pudo garantizar. `AuthProvider` la trata como
 * fail-closed: no expone la sesión nueva.
 */
export class TenantIsolationError extends Error {
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'TenantIsolationError';
    this.cause = cause;
  }
}

function normalizeId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Decide qué hacer con los datos locales según el usuario anterior y el nuevo.
 * Función pura para poder probar la tabla de casos sin tocar disco.
 */
export function decideTenantTransition(
  prevUserId: string | null | undefined,
  nextUserId: string | null | undefined,
): TenantAction {
  const prev = normalizeId(prevUserId);
  const next = normalizeId(nextUserId);
  if (!next) return 'keep'; // sesión cerrada: conservar para el mismo usuario
  if (!prev) return 'adopt'; // primer login conocido en este dispositivo
  if (prev === next) return 'keep';
  return 'wipe';
}

export interface TenantWipeDeps {
  resetDatabase: () => Promise<void>;
  removeItem: (key: string) => Promise<void>;
  allKeys: () => Promise<readonly string[]>;
}

export interface TenantTransitionDeps extends TenantWipeDeps {
  readLastUser: () => Promise<string | null>;
  writeLastUser: (userId: string) => Promise<void>;
}

export interface WipeResult {
  removedKeys: string[];
  dbReset: boolean;
}

/**
 * Purga el rastro del inquilino anterior: base local + claves de AsyncStorage.
 *
 * Intenta TODOS los pasos aunque uno falle (la base es el volumen más grande y
 * no debe quedarse sin resetear porque una clave esté trabada) y después lanza
 * si algo no se pudo completar. El marcador de usuario se escribe al final, así
 * que un fallo acá deja la decisión intacta y el próximo login vuelve a purgar.
 */
export async function wipeLocalTenantData(deps: TenantWipeDeps): Promise<WipeResult> {
  const removedKeys: string[] = [];
  const failures: Array<{ step: string; error: unknown }> = [];

  // Las claves conocidas no necesitan enumeración: si `allKeys` falla, lo que
  // se puede purgar igual se purga.
  for (const key of TENANT_STORAGE_KEYS) {
    try {
      await deps.removeItem(key);
      removedKeys.push(key);
    } catch (error) {
      failures.push({ step: `removeItem:${key}`, error });
    }
  }

  let prefixKeys: string[] = [];
  try {
    const existing = await deps.allKeys();
    prefixKeys = existing.filter((key) =>
      TENANT_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix)),
    );
  } catch (error) {
    // Sin enumeración no se puede afirmar que la caché por evento quedó limpia.
    failures.push({ step: 'allKeys', error });
  }

  for (const key of prefixKeys) {
    try {
      await deps.removeItem(key);
      removedKeys.push(key);
    } catch (error) {
      failures.push({ step: `removeItem:${key}`, error });
    }
  }

  let dbReset = false;
  try {
    await deps.resetDatabase();
    dbReset = true;
  } catch (error) {
    failures.push({ step: 'resetDatabase', error });
  }

  if (failures.length > 0) {
    const steps = failures.map((failure) => failure.step).join(', ');
    throw new TenantIsolationError(
      `La purga del inquilino anterior quedó incompleta (${steps}); no se expone la sesión.`,
      failures,
    );
  }
  return { removedKeys, dbReset };
}

/**
 * Aplica la transición y persiste el usuario actual. Devuelve la acción tomada.
 * Un `keep` sin usuario previo conocido (primer arranque sin sesión) no escribe.
 *
 * Falla cerrado: si no se puede leer el marcador, no se puede distinguir "primer
 * login en este dispositivo" de "otro usuario", y elegir `adopt` entregaría la
 * base y las colas del anterior. Si no se puede escribir, el próximo login de
 * otro usuario adoptaría este almacenamiento. En ambos casos se lanza.
 */
export async function applyTenantTransition(
  nextUserId: string | null | undefined,
  deps: TenantTransitionDeps,
): Promise<TenantAction> {
  let prev: string | null;
  try {
    prev = await deps.readLastUser();
  } catch (error) {
    throw new TenantIsolationError(
      'No se pudo leer el último usuario del dispositivo; no se expone la sesión.',
      error,
    );
  }

  const action = decideTenantTransition(prev, nextUserId);
  if (action === 'wipe') await wipeLocalTenantData(deps);

  const next = normalizeId(nextUserId);
  if (next && action !== 'keep') {
    try {
      await deps.writeLastUser(next);
    } catch (error) {
      throw new TenantIsolationError(
        'No se pudo registrar el usuario del dispositivo; no se expone la sesión.',
        error,
      );
    }
  }
  return action;
}

/**
 * Dependencias de producción: AsyncStorage + base WatermelonDB real.
 * La base se importa de forma diferida: el arranque (login) no debe forzar la
 * inicialización del motor nativo; solo se toca si hay que purgar a otro usuario.
 *
 * Ninguna de estas operaciones traga su error (HITO 109): son las que deciden el
 * aislamiento, así que un fallo tiene que llegar a `applyTenantTransition` y
 * negar la sesión en vez de degradarse a `adopt`.
 */
export function defaultTenantDeps(): TenantTransitionDeps {
  return {
    readLastUser: () => AsyncStorage.getItem(LAST_USER_KEY),
    writeLastUser: async (userId) => {
      await AsyncStorage.setItem(LAST_USER_KEY, userId);
    },
    removeItem: async (key) => {
      await AsyncStorage.removeItem(key);
    },
    allKeys: async () => (await AsyncStorage.getAllKeys()) ?? [],
    resetDatabase: async () => {
      const { database } = await import('./database');
      await database.write(async () => {
        await database.unsafeResetDatabase();
      });
    },
  };
}
