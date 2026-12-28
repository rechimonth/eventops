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

import AsyncStorage from '@react-native-async-storage/async-storage';
import { RETRY_QUEUE_KEY, RETRY_DEAD_KEY } from '../sync/RetryQueue';
import { MEMBERS_OUTBOX_KEY, MEMBERS_OUTBOX_DEAD_KEY } from '../lib/membersOutbox';
import { PENDING_INVITE_KEY } from '../lib/pendingInvite';
import { MEMBERS_CACHE_PREFIX } from '../lib/membersCache';
import { LAST_SYNC_KEY } from '../sync/lastSync';
import { CONFLICTS_KEY } from '../sync/conflicts';
import { REJECTED_KEY } from '../sync/rejectedRows';

export const LAST_USER_KEY = '@eventops/last-user-id';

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
];

/** Claves por evento (`.../members-cache/<eventId>`): se borran por prefijo. */
export const TENANT_STORAGE_PREFIXES: readonly string[] = [MEMBERS_CACHE_PREFIX];

export type TenantAction = 'adopt' | 'keep' | 'wipe';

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

/** Purga el rastro del inquilino anterior: base local + claves de AsyncStorage. */
export async function wipeLocalTenantData(deps: TenantWipeDeps): Promise<WipeResult> {
  const existing = await deps.allKeys();
  const targets = new Set<string>(TENANT_STORAGE_KEYS);
  for (const key of existing) {
    if (TENANT_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))) targets.add(key);
  }

  const removedKeys: string[] = [];
  for (const key of targets) {
    await deps.removeItem(key);
    removedKeys.push(key);
  }

  // Primero las colas y la caché: si el reset de la base fallara, el siguiente
  // login reintenta el borrado igual (la decisión depende del usuario guardado,
  // que recién se escribe al final).
  await deps.resetDatabase();
  return { removedKeys, dbReset: true };
}

/**
 * Aplica la transición y persiste el usuario actual. Devuelve la acción tomada.
 * Un `keep` sin usuario previo conocido (primer arranque sin sesión) no escribe.
 */
export async function applyTenantTransition(
  nextUserId: string | null | undefined,
  deps: TenantTransitionDeps,
): Promise<TenantAction> {
  const prev = await deps.readLastUser();
  const action = decideTenantTransition(prev, nextUserId);
  if (action === 'wipe') await wipeLocalTenantData(deps);

  const next = normalizeId(nextUserId);
  if (next && action !== 'keep') await deps.writeLastUser(next);
  return action;
}

/**
 * Dependencias de producción: AsyncStorage + base WatermelonDB real.
 * La base se importa de forma diferida: el arranque (login) no debe forzar la
 * inicialización del motor nativo; solo se toca si hay que purgar a otro usuario.
 */
export function defaultTenantDeps(): TenantTransitionDeps {
  return {
    readLastUser: async () => {
      try {
        return await AsyncStorage.getItem(LAST_USER_KEY);
      } catch {
        return null;
      }
    },
    writeLastUser: async (userId) => {
      try {
        await AsyncStorage.setItem(LAST_USER_KEY, userId);
      } catch {
        // best-effort: si no se persiste, el próximo login vuelve a "adoptar".
      }
    },
    removeItem: async (key) => {
      try {
        await AsyncStorage.removeItem(key);
      } catch {
        // best-effort: una clave que no se puede borrar no debe romper el login.
      }
    },
    allKeys: async () => {
      try {
        return (await AsyncStorage.getAllKeys()) ?? [];
      } catch {
        return [];
      }
    },
    resetDatabase: async () => {
      const { database } = await import('./database');
      await database.write(async () => {
        await database.unsafeResetDatabase();
      });
    },
  };
}
