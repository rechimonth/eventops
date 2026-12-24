// HITO 36: recuperación de la cuarentena del outbox de colaboradores.
//
// Hasta el HITO 35 un cambio de rol o una baja que fallaba de forma permanente
// (403/RLS, esquema, constraint) pasaba a `members-outbox-dead` y desaparecía:
// el panel solo contaba la cola activa, así que el organizador creía que su
// cambio se había enviado. Este módulo hace la cuarentena visible y accionable,
// reutilizando el patrón del HITO 27 (reintentar / descartar de forma explícita).
//
// Diferencias con la cuarentena de sincronización:
// - Las operaciones se identifican por fila (`eventId:userId`), no por id de
//   entrada, porque el outbox deduplica por fila desde el HITO 35.
// - Reintentar fija `queuedAt = now` y limpia `reason`: es una instrucción nueva
//   del usuario, así que no puede quedar como la entrada más vieja y ser la
//   primera que el tope de cola descarte.
// - Si la cola activa ya tiene una intención igual o más nueva para la fila, la
//   entrada en cuarentena queda obsoleta: se omite y se conserva en cuarentena
//   para que el descarte sea explícito (nunca se borra sola).
// - Descartar exige claves explícitas; no existe un "vaciar todo" implícito.

import {
  MEMBERS_OUTBOX_DEAD_MAX,
  MEMBERS_OUTBOX_MAX,
  loadDeadMemberOps,
  loadMemberOps,
  memberOpKey,
  saveDeadMemberOps,
  saveMemberOps,
  type MemberOp,
} from './membersOutbox';
import { memberRoleLabel } from './members';
import type { SyncErrorKind } from '../sync/syncErrors';

export interface MemberRequeueResult {
  active: MemberOp[];
  dead: MemberOp[];
  /** Claves (`eventId:userId`) devueltas a la cola activa. */
  requeued: string[];
  /** Claves omitidas por tener ya una intención igual o más nueva en cola. */
  skipped: string[];
}

export interface MemberDiscardResult {
  dead: MemberOp[];
  discarded: string[];
}

function byNewest(a: MemberOp, b: MemberOp): number {
  return a.queuedAt - b.queuedAt;
}

/**
 * Recorta la cola activa a `MEMBERS_OUTBOX_MAX` descartando las intenciones más
 * antiguas. Conserva el orden de drenaje de las que sobreviven.
 */
function trimActive(ops: MemberOp[]): MemberOp[] {
  if (ops.length <= MEMBERS_OUTBOX_MAX) return ops;
  const excess = ops.length - MEMBERS_OUTBOX_MAX;
  const oldestFirst = ops
    .map((op, index) => ({ index, queuedAt: op.queuedAt }))
    .sort((a, b) => a.queuedAt - b.queuedAt || a.index - b.index)
    .slice(0, excess);
  const drop = new Set(oldestFirst.map((entry) => entry.index));
  return ops.filter((_, index) => !drop.has(index));
}

/**
 * Devuelve operaciones de la cuarentena a la cola activa, listas para el próximo
 * drenaje. `keys` indefinido selecciona toda la cuarentena.
 */
export function requeueDeadMemberOps(
  dead: readonly MemberOp[],
  active: readonly MemberOp[],
  now: number,
  keys?: string[],
): MemberRequeueResult {
  const wanted = keys ? new Set(keys) : null;

  const requeued: string[] = [];
  const skipped: string[] = [];
  let nextActive = [...active];
  const remaining: MemberOp[] = [];

  for (const op of dead) {
    const key = memberOpKey(op);
    if (wanted && !wanted.has(key)) {
      remaining.push(op);
      continue;
    }

    const sameRow = nextActive.filter((candidate) => memberOpKey(candidate) === key);
    if (sameRow.length > 0) {
      const newestActive = Math.max(...sameRow.map((candidate) => candidate.queuedAt));
      if (newestActive >= op.queuedAt) {
        skipped.push(key);
        remaining.push(op);
        continue;
      }
      nextActive = nextActive.filter((candidate) => memberOpKey(candidate) !== key);
    }

    // El reintento es una intención nueva: se descarta el motivo anterior y se
    // marca con la hora actual para no quedar como la entrada más antigua.
    const { reason: _previousReason, ...rest } = op;
    nextActive.push({ ...rest, queuedAt: now });
    requeued.push(key);
  }

  return { active: trimActive(nextActive), dead: remaining, requeued, skipped };
}

/**
 * Quita operaciones de la cuarentena de forma explícita. Sin claves no hace
 * nada: el descarte masivo accidental es justo lo que este módulo evita.
 */
export function discardDeadMemberOps(
  dead: readonly MemberOp[],
  keys: readonly string[],
): MemberDiscardResult {
  if (keys.length === 0) return { dead: [...dead], discarded: [] };

  const wanted = new Set(keys);
  const discarded: string[] = [];
  const remaining = dead.filter((op) => {
    const key = memberOpKey(op);
    if (!wanted.has(key)) return true;
    discarded.push(key);
    return false;
  });

  return { dead: remaining, discarded };
}

/**
 * Fusiona entradas nuevas en la cuarentena sin duplicar filas: la intención más
 * nueva de cada `eventId:userId` gana y el resultado se recorta al tope. Sin esto,
 * reintentar y volver a fallar acumularía una fila por intento.
 */
export function mergeDeadMemberOps(
  existing: readonly MemberOp[],
  incoming: readonly MemberOp[],
): MemberOp[] {
  const byKey = new Map<string, MemberOp>();
  for (const op of [...existing, ...incoming]) {
    const key = memberOpKey(op);
    const current = byKey.get(key);
    if (!current || op.queuedAt >= current.queuedAt) byKey.set(key, op);
  }
  const merged = [...byKey.values()].sort(byNewest);
  return merged.length > MEMBERS_OUTBOX_DEAD_MAX
    ? merged.slice(merged.length - MEMBERS_OUTBOX_DEAD_MAX)
    : merged;
}

export function filterMemberOpsByEvent(ops: readonly MemberOp[], eventId: string): MemberOp[] {
  const id = eventId.trim();
  return ops.filter((op) => op.eventId === id);
}

/** Etiqueta legible de la operación, para la lista de cuarentena. */
export function describeMemberOp(op: MemberOp): string {
  switch (op.kind) {
    case 'upsert':
      return op.role ? `Alta como ${memberRoleLabel(op.role)}` : 'Alta';
    case 'role':
      return op.role ? `Cambio de rol a ${memberRoleLabel(op.role)}` : 'Cambio de rol';
    case 'remove':
      return 'Baja del evento';
  }
}

const REASON_LABELS: Record<SyncErrorKind, string> = {
  offline: 'Sin conexión',
  auth: 'Sesión no válida',
  forbidden: 'Sin permiso (RLS)',
  schema: 'Esquema desactualizado',
  conflict: 'Conflicto de datos',
  server: 'Error del servidor',
  crypto: 'Datos cifrados ilegibles',
  unknown: 'Error desconocido',
};

/** Explica por qué la operación quedó en cuarentena (HITO 36). */
export function describeMemberOpReason(reason: SyncErrorKind | undefined): string | null {
  return reason ? REASON_LABELS[reason] : null;
}

// --- Persistencia (AsyncStorage) -------------------------------------------

export async function listDeadMemberOps(eventId?: string): Promise<MemberOp[]> {
  const dead = await loadDeadMemberOps();
  return eventId === undefined ? dead : filterMemberOpsByEvent(dead, eventId);
}

export async function deadMemberOpsCount(eventId?: string): Promise<number> {
  return (await listDeadMemberOps(eventId)).length;
}

/**
 * Devuelve a la cola activa las claves indicadas (o toda la cuarentena si se
 * omite) y persiste ambas listas. Devuelve el resultado puro para que la UI
 * informe cuántas volvieron y cuántas quedaron obsoletas.
 */
export async function requeueDeadMemberOpsPersistent(
  keys?: string[],
  now: number = Date.now(),
): Promise<MemberRequeueResult> {
  const [dead, active] = await Promise.all([loadDeadMemberOps(now), loadMemberOps(now)]);
  const result = requeueDeadMemberOps(dead, active, now, keys);
  await saveMemberOps(result.active, now);
  await saveDeadMemberOps(result.dead, now);
  return result;
}

/** Descarta claves explícitas de la cuarentena y persiste el resto. */
export async function discardDeadMemberOpsPersistent(
  keys: string[],
  now: number = Date.now(),
): Promise<MemberDiscardResult> {
  const dead = await loadDeadMemberOps(now);
  const result = discardDeadMemberOps(dead, keys);
  if (result.discarded.length > 0) await saveDeadMemberOps(result.dead, now);
  return result;
}
