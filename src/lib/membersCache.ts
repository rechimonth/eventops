// Caché offline de la plantilla de colaboradores (HITO 30).
//
// `event_members` es plano de control: las ESCRITURAS requieren conexión (RLS
// exige que el propietario autenticado gestione la membresía y la tabla no
// tiene `id`/`updated_at` para sincronizarse por WatermelonDB). Pero la app es
// offline-first: si el panel de colaboradores falla entero sin red, el usuario
// pierde incluso la lectura de quién tiene acceso a su evento.
//
// Este módulo guarda la última plantilla conocida por evento en AsyncStorage y
// la sirve cuando no hay conexión. Es SOLO lectura: nunca se escribe membresía
// desde la caché. La validación de forma es pura (sin AsyncStorage) para poder
// testearla en CI.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { isMemberRole } from './team';
import type { EventMember } from './members';
import { classifySyncError } from '../sync/syncErrors';
import { withLocalStorageMutation } from '../db/localMaintenance';

const SNAPSHOT_VERSION = 1;
export const MEMBERS_CACHE_PREFIX = '@eventops/members-cache/';
export const MEMBERS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface MembersSnapshot {
  members: EventMember[];
  savedAt: number;
}

/** Clave de almacenamiento por evento (un evento nunca pisa la caché de otro). */
export function membersCacheKey(eventId: string): string {
  return `${MEMBERS_CACHE_PREFIX}${eventId.trim()}`;
}

/** Normaliza y descarta filas inválidas; deduplica por (eventId,userId). */
function normalizeMembers(members: readonly EventMember[]): EventMember[] {
  const byKey = new Map<string, EventMember>();
  for (const m of members) {
    if (!m || !isMemberRole(m.role)) continue;
    const eventId = typeof m.eventId === 'string' ? m.eventId.trim() : '';
    const userId = typeof m.userId === 'string' ? m.userId.trim() : '';
    if (!eventId || !userId) continue;
    const createdAt = typeof m.createdAt === 'string' ? m.createdAt : undefined;
    byKey.set(`${eventId}:${userId}`, { eventId, userId, role: m.role, createdAt });
  }
  return [...byKey.values()];
}

export function serializeMembersSnapshot(members: readonly EventMember[], savedAt: number): string {
  return JSON.stringify({ v: SNAPSHOT_VERSION, savedAt, members: normalizeMembers(members) });
}

/**
 * Parsea una instantánea. Devuelve `null` si el JSON es inválido, la versión no
 * coincide o falta un `savedAt` finito. Las filas individuales malformadas se
 * descartan en vez de invalidar toda la caché (una fila rota no debe borrar la
 * plantilla entera que el usuario necesita ver offline).
 */
export function parseMembersSnapshot(raw: string | null | undefined): MembersSnapshot | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  if (obj.v !== SNAPSHOT_VERSION) return null;
  const savedAt = obj.savedAt;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null;
  if (!Array.isArray(obj.members)) return null;
  return { members: normalizeMembers(obj.members as EventMember[]), savedAt };
}

/** ¿La copia es más vieja que el TTL? Sirve para avisar al usuario. */
export function isMembersSnapshotStale(
  savedAt: number,
  now: number = Date.now(),
  ttlMs: number = MEMBERS_CACHE_TTL_MS,
): boolean {
  if (!Number.isFinite(savedAt)) return true;
  return now - savedAt > ttlMs;
}

/**
 * Guarda la plantilla. Best-effort: un fallo de AsyncStorage no debe romper una
 * lectura que sí tuvo éxito. Devuelve si se pudo persistir.
 */
export async function saveMembersSnapshot(
  eventId: string,
  members: readonly EventMember[],
  savedAt: number = Date.now(),
): Promise<boolean> {
  const id = typeof eventId === 'string' ? eventId.trim() : '';
  if (!id) return false;
  try {
    await withLocalStorageMutation(() => AsyncStorage.setItem(membersCacheKey(id), serializeMembersSnapshot(members, savedAt)));
    return true;
  } catch {
    return false;
  }
}

export async function loadMembersSnapshot(eventId: string): Promise<MembersSnapshot | null> {
  const id = typeof eventId === 'string' ? eventId.trim() : '';
  if (!id) return null;
  try {
    return parseMembersSnapshot(await AsyncStorage.getItem(membersCacheKey(id)));
  } catch {
    return null;
  }
}

export async function clearMembersSnapshot(eventId: string): Promise<void> {
  const id = typeof eventId === 'string' ? eventId.trim() : '';
  if (!id) return;
  try {
    await withLocalStorageMutation(() => AsyncStorage.removeItem(membersCacheKey(id)));
  } catch {
    // best-effort
  }
}

export interface MembersFetchResult {
  members: EventMember[];
  /** true cuando la plantilla viene de la copia local (sin conexión). */
  fromCache: boolean;
  /** epoch ms de la copia guardada (solo si `fromCache`). */
  savedAt?: number;
}

/**
 * Orquesta fetch remoto + caché offline. Si el fetch funciona, guarda la copia
 * y devuelve datos frescos. Solo la falta de RED cae a la copia local: un error
 * de auth/RLS/esquema se propaga para que la UI muestre la causa real en vez de
 * ocultarla detrás de "offline" (mismo principio que syncErrors en HITO 5).
 *
 * `fetchMembers` se inyecta para testear sin Supabase (igual que retryDrain).
 */
export async function resolveMembersWithCache(
  eventId: string,
  fetchMembers: (id: string) => Promise<EventMember[]>,
  now: number = Date.now(),
): Promise<MembersFetchResult> {
  try {
    const members = await fetchMembers(eventId);
    await saveMembersSnapshot(eventId, members, now);
    return { members, fromCache: false };
  } catch (error) {
    if (classifySyncError(error).kind !== 'offline') throw error;
    const snapshot = await loadMembersSnapshot(eventId);
    if (!snapshot) throw error;
    return { members: snapshot.members, fromCache: true, savedAt: snapshot.savedAt };
  }
}
