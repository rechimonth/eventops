// Acceso a `event_members` desde la app (HITO 21).
//
// Es plano de control, no offline: estas operaciones requieren conexión y
// respetan las políticas de 0010 (el propietario gestiona; un colaborador solo
// puede salir). La validación de entrada vive en `members.ts`.

import {
  buildMemberPayload,
  parseMemberUserId,
  toEventMember,
  type EventMember,
  type MemberRow,
} from './members';
import { resolveMembersWithCache, type MembersFetchResult } from './membersCache';
import {
  assertMemberOutboxReadable,
  enqueueMemberOpPersistent,
  getMemberOutboxStatus,
  flushMemberOps,
  loadDeadMemberOps,
  loadMemberOps,
  pendingMemberOpsCount,
  saveDeadMemberOps,
  saveMemberOps,
  type MemberFlushSummary,
  type MemberOutboxStatus,
} from './membersOutbox';
import { mergeDeadMemberOps } from './membersDeadLetter';
import { classifySyncError } from '../sync/syncErrors';
import { supabase } from './supabase';
import type { MemberRole } from './team';

export type { MembersFetchResult } from './membersCache';
export type { MemberFlushSummary, MemberOp, MemberOutboxStatus } from './membersOutbox';
export { getMemberOutboxStatus, memberOpKey, pendingMemberOpsCount } from './membersOutbox';
// HITO 36: la cuarentena se revisa desde el panel de colaboradores.
export {
  deadMemberOpsCount,
  describeMemberOp,
  describeMemberOpReason,
  discardDeadMemberOpsPersistent,
  listDeadMemberOps,
  requeueDeadMemberOpsPersistent,
} from './membersDeadLetter';

const TABLE = 'event_members';
const COLUMNS = 'event_id,user_id,role,created_at';

function assertMember(eventId: string, userId: string, role: unknown) {
  const result = buildMemberPayload(eventId, userId, role);
  if (!result.ok) throw new Error(result.error);
  return result.payload;
}

function assertIds(eventId: string, userId: string) {
  const id = eventId.trim();
  if (!id) throw new Error('Falta el evento');
  const parsed = parseMemberUserId(userId);
  if (!parsed) throw new Error('El ID de usuario no es un UUID válido');
  return { event_id: id, user_id: parsed };
}

export async function fetchEventMembers(eventId: string): Promise<EventMember[]> {
  const { data, error } = await supabase
    .from(TABLE)
    .select(COLUMNS)
    .eq('event_id', eventId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return ((data ?? []) as MemberRow[]).map(toEventMember);
}

/**
 * HITO 30: lectura tolerante a fallos de red. Delega en `resolveMembersWithCache`
 * (módulo puro, sin Supabase) para que la lógica se testee sin red.
 */
export function fetchEventMembersWithCache(eventId: string): Promise<MembersFetchResult> {
  return resolveMembersWithCache(eventId, fetchEventMembers);
}

export interface MemberWriteOutcome {
  /** true si el cambio quedó en la cola offline y se enviará al reconectar. */
  queued: boolean;
}

// --- Escrituras remotas crudas (siempre requieren red) ---------------------

async function addEventMemberRemote(
  eventId: string,
  userId: string,
  role: MemberRole,
): Promise<void> {
  const payload = assertMember(eventId, userId, role);
  const { error } = await supabase.from(TABLE).insert(payload);
  if (error) throw error;
}

async function setEventMemberRoleRemote(
  eventId: string,
  userId: string,
  role: MemberRole,
): Promise<void> {
  const payload = assertMember(eventId, userId, role);
  const { error } = await supabase
    .from(TABLE)
    .update({ role: payload.role })
    .eq('event_id', payload.event_id)
    .eq('user_id', payload.user_id);
  if (error) throw error;
}

async function removeEventMemberRemote(eventId: string, userId: string): Promise<void> {
  const { event_id, user_id } = assertIds(eventId, userId);
  const { error } = await supabase
    .from(TABLE)
    .delete()
    .eq('event_id', event_id)
    .eq('user_id', user_id);
  if (error) throw error;
}

// --- Escrituras de la app (offline-first) ----------------------------------
//
// HITO 35: el alta exige conexión (el `user_id` es un UUID de Auth que solo el
// servidor valida con la FK); encolarla offline solo generaría cuarentena por
// UUIDs mal tipeados. El cambio de rol y la baja sí se encolan: operan sobre un
// colaborador ya existente y son las acciones que un organizador necesita sin
// cobertura. Al reconectar, `flushMembersOutbox` las drena en orden.

export async function addEventMember(
  eventId: string,
  userId: string,
  role: MemberRole,
): Promise<MemberWriteOutcome> {
  await addEventMemberRemote(eventId, userId, role);
  return { queued: false };
}

export async function setEventMemberRole(
  eventId: string,
  userId: string,
  role: MemberRole,
): Promise<MemberWriteOutcome> {
  const payload = assertMember(eventId, userId, role);
  try {
    await setEventMemberRoleRemote(payload.event_id, payload.user_id, payload.role);
    return { queued: false };
  } catch (error) {
    if (classifySyncError(error).kind !== 'offline') throw error;
    await enqueueMemberOpPersistent({
      eventId: payload.event_id,
      userId: payload.user_id,
      kind: 'role',
      role: payload.role,
      queuedAt: Date.now(),
    });
    return { queued: true };
  }
}

export async function removeEventMember(
  eventId: string,
  userId: string,
): Promise<MemberWriteOutcome> {
  const { event_id, user_id } = assertIds(eventId, userId);
  try {
    await removeEventMemberRemote(event_id, user_id);
    return { queued: false };
  } catch (error) {
    if (classifySyncError(error).kind !== 'offline') throw error;
    await enqueueMemberOpPersistent({
      eventId: event_id,
      userId: user_id,
      kind: 'remove',
      queuedAt: Date.now(),
    });
    return { queued: true };
  }
}

/**
 * HITO 35: drena la cola offline. Devuelve el resumen (aplicadas, pendientes,
 * cuarentena). Un fallo reintentable conserva el resto; uno permanente pasa a
 * cuarentena. Se llama al abrir el panel y al reconectar.
 */
export async function flushMembersOutbox(): Promise<MemberFlushSummary> {
  // Un blob bloqueado o corrupto en cualquiera de las dos colas no puede
  // confundirse con una cola vacía ni permitir escrituras remotas.
  await assertMemberOutboxReadable();
  const ops = await loadMemberOps();
  if (ops.length === 0) {
    return { applied: 0, remaining: [], dead: [], failures: [], stopped: false };
  }

  const summary = await flushMemberOps(ops, {
    upsert: (eventId, userId, role) => addEventMemberRemote(eventId, userId, role),
    setRole: (eventId, userId, role) => setEventMemberRoleRemote(eventId, userId, role),
    remove: (eventId, userId) => removeEventMemberRemote(eventId, userId),
  });

  // Persistir primero los fallos permanentes evita perder su única copia si
  // falla después la escritura de la cola activa.
  if (summary.dead.length > 0) {
    const dead = await loadDeadMemberOps();
    await saveDeadMemberOps(mergeDeadMemberOps(dead, summary.dead));
  }
  await saveMemberOps(summary.remaining);
  return summary;
}

// HITO 31: el organizador invita por email. La resolución email -> user_id y la
// autorización (¿es el propietario?) viven en el backend con `service_role`;
// aquí solo se manda el JWT de la sesión.
const API = process.env.EXPO_PUBLIC_AI_API ?? '';

export async function inviteEventMemberByEmail(
  eventId: string,
  email: string,
  role: MemberRole,
): Promise<string> {
  if (!API) throw new Error('El backend no está configurado (EXPO_PUBLIC_AI_API)');
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Necesitás iniciar sesión para invitar');

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(`${API}/members/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ eventId: eventId.trim(), email, role }),
      signal: ctrl.signal,
    });
    const body = (await r.json().catch(() => null)) as { ok?: boolean; userId?: string; error?: string } | null;
    if (!r.ok || !body?.ok) {
      throw new Error(body?.error ?? 'No se pudo completar la invitación');
    }
    return String(body.userId ?? '');
  } finally {
    clearTimeout(t);
  }
}
