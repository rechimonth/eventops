// HITO 45: cerrar sesión con cambios sin subir no puede ser silencioso.
//
// El HITO 44 purga el almacenamiento local cuando entra un usuario DISTINTO en
// el mismo dispositivo. Cerrar sesión, por sí solo, no borra nada: el mismo
// usuario que vuelve conserva su caché y su cola. Pero si cierra sesión con
// cambios pendientes y acto seguido entra otra persona, esos cambios se
// pierden sin aviso. Además el usuario cree que su trabajo quedó guardado en
// el servidor cuando en realidad solo está en el teléfono.
//
// Este módulo resume el trabajo local sin enviar y decide si el logout debe
// pedir confirmación. Es lógica pura (dependencias inyectadas) para poder
// testearla en CI sin red ni Supabase; el cableado real vive al final.

import {
  pendingCount,
  deadLetterCount,
} from '../sync/RetryQueue';
import {
  pendingMemberOpsCount,
  loadDeadMemberOps,
} from '../lib/membersOutbox';

export interface UnsyncedCounts {
  /** Cambios que fallaron y esperan reintento (cola activa). */
  retryQueue: number;
  /** Cambios que agotaron los reintentos y esperan decisión del usuario. */
  deadLetters: number;
  /** Operaciones de colaboradores pendientes de enviar. */
  memberOps: number;
  /** Operaciones de colaboradores en cuarentena. */
  memberDead: number;
}

export type UnsyncedInput = Partial<UnsyncedCounts> & {
  /**
   * Cierto si alguna lectura local falló. No saber qué hay pendiente es motivo
   * suficiente para pedir confirmación: mejor preguntar de más que perder datos.
   */
  readFailed?: boolean;
};

export interface UnsyncedSummary {
  counts: UnsyncedCounts;
  /** Cambios activos que el próximo drenaje enviaría. */
  pending: number;
  /** Registros que requieren revisión manual (cuarentena). */
  quarantined: number;
  total: number;
  hasUnsynced: boolean;
  readFailed: boolean;
  /** Líneas humanas, en orden estable, omitiendo los grupos vacíos. */
  lines: string[];
}

function toCount(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
  return n > 0 ? n : 0;
}

/**
 * Normaliza los conteos y arma el resumen que consume la UI. No inventa
 * trabajo: con todo en cero y sin fallo de lectura, `hasUnsynced` es falso.
 */
export function summarizeUnsynced(input: UnsyncedInput = {}): UnsyncedSummary {
  const counts: UnsyncedCounts = {
    retryQueue: toCount(input.retryQueue),
    deadLetters: toCount(input.deadLetters),
    memberOps: toCount(input.memberOps),
    memberDead: toCount(input.memberDead),
  };
  const readFailed = Boolean(input.readFailed);
  const pending = counts.retryQueue + counts.memberOps;
  const quarantined = counts.deadLetters + counts.memberDead;
  const total = pending + quarantined;
  const hasUnsynced = total > 0 || readFailed;

  const lines: string[] = [];
  if (counts.retryQueue > 0) {
    lines.push(
      `${counts.retryQueue} ${counts.retryQueue === 1 ? 'cambio' : 'cambios'} sin enviar (cola de reintentos)`,
    );
  }
  if (counts.memberOps > 0) {
    lines.push(
      `${counts.memberOps} ${counts.memberOps === 1 ? 'operación' : 'operaciones'} de colaboradores sin enviar`,
    );
  }
  if (counts.deadLetters > 0) {
    lines.push(
      `${counts.deadLetters} ${counts.deadLetters === 1 ? 'cambio' : 'cambios'} en cuarentena (revisar o descartar)`,
    );
  }
  if (counts.memberDead > 0) {
    lines.push(
      `${counts.memberDead} ${counts.memberDead === 1 ? 'operación' : 'operaciones'} de colaboradores en cuarentena`,
    );
  }
  if (readFailed) {
    lines.push('No se pudo verificar la cola local; confirmá que querés salir.');
  }

  return { counts, pending, quarantined, total, hasUnsynced, readFailed, lines };
}

export type LogoutDecision = 'proceed' | 'warn';

/**
 * Sin trabajo pendiente se sale directo. Con trabajo pendiente se pide
 * confirmación explícita; el usuario decide si acepta el riesgo.
 */
export function decideLogout(summary: UnsyncedSummary, confirmed: boolean): LogoutDecision {
  if (!summary.hasUnsynced) return 'proceed';
  return confirmed ? 'proceed' : 'warn';
}

export interface LogoutDeps {
  collect: () => Promise<UnsyncedInput>;
  signOut: () => Promise<{ error?: unknown } | void>;
}

export type LogoutOutcome =
  | { status: 'blocked'; summary: UnsyncedSummary }
  | { status: 'signed-out'; summary: UnsyncedSummary }
  | { status: 'sign-out-failed'; summary: UnsyncedSummary; error: unknown };

/**
 * Recolecta el trabajo local y ejecuta el logout solo si no hay pendientes o si
 * el llamador confirmó. Un fallo del propio `signOut` no se traga: se devuelve
 * para que la UI muestre el error y no deje al usuario creyendo que salió.
 */
export async function signOutWithGuard(
  deps: LogoutDeps,
  options: { confirmed?: boolean } = {},
): Promise<LogoutOutcome> {
  const summary = summarizeUnsynced(await deps.collect());
  if (decideLogout(summary, options.confirmed === true) === 'warn') {
    return { status: 'blocked', summary };
  }
  try {
    const result = await deps.signOut();
    if (result && typeof result === 'object' && 'error' in result && result.error) {
      return { status: 'sign-out-failed', summary, error: result.error };
    }
    return { status: 'signed-out', summary };
  } catch (error) {
    return { status: 'sign-out-failed', summary, error };
  }
}

/**
 * Fuentes de lectura de las colas locales. Se inyectan para poder probar el
 * camino de fallo sin depender del mock de AsyncStorage.
 */
export interface UnsyncedReaders {
  retryQueue: () => Promise<number>;
  deadLetters: () => Promise<number>;
  memberOps: () => Promise<number>;
  deadMemberOps: () => Promise<readonly unknown[]>;
}

export const defaultUnsyncedReaders: UnsyncedReaders = {
  retryQueue: pendingCount,
  deadLetters: deadLetterCount,
  memberOps: () => pendingMemberOpsCount(),
  deadMemberOps: () => loadDeadMemberOps(),
};

/**
 * Lectura real de las colas locales. Cada fuente se protege por separado: si
 * una falla, se marca `readFailed` y el logout pedirá confirmación en vez de
 * asumir que no hay nada que perder.
 */
export async function collectUnsyncedWork(
  readers: UnsyncedReaders = defaultUnsyncedReaders,
): Promise<UnsyncedInput> {
  let readFailed = false;

  const safe = async <T>(read: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await read();
    } catch {
      readFailed = true;
      return fallback;
    }
  };

  const [retryQueue, deadLetters, memberOps, deadMemberOps] = await Promise.all([
    safe(readers.retryQueue, 0),
    safe(readers.deadLetters, 0),
    safe(readers.memberOps, 0),
    safe(readers.deadMemberOps, [] as readonly unknown[]),
  ]);

  return {
    retryQueue,
    deadLetters,
    memberOps,
    memberDead: Array.isArray(deadMemberOps) ? deadMemberOps.length : 0,
    readFailed,
  };
}

/** Dependencias de producción: colas reales + `supabase.auth.signOut()`. */
export function defaultLogoutDeps(): LogoutDeps {
  return {
    collect: collectUnsyncedWork,
    signOut: async () => {
      const { supabase } = await import('../lib/supabase');
      return supabase.auth.signOut();
    },
  };
}
