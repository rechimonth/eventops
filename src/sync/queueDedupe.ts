// HITO 28: una sola entrada por fila en la cola de reintentos.
//
// `syncEngine` encola con id `tabla:fila:timestamp`, así que la misma fila podía
// acumular una entrada por cada drenaje fallido. El upsert es idempotente, pero
// la cola crecía sin límite y la cuarentena mostraba la misma fila repetida.
//
// Reglas:
// - La clave de fila es `tabla + payload.id`; el id de entrada NO sirve porque
//   cambia en cada encolado.
// - Gana la entrada más nueva (payload más reciente); las anteriores se
//   descartan porque reintentar un payload viejo nunca es lo que se quiere.
// - La operación más nueva manda: un soft-delete posterior a un upsert deja solo
//   el soft-delete, y un upsert posterior a un soft-delete resucita la fila.
// - Es lógica pura (sin AsyncStorage ni Supabase) para testearla en CI.

import type { RetryRecord } from './retryDrain';

/** Identidad de fila remota: tabla + id del payload. */
export function rowKeyOf(rec: RetryRecord): string {
  const payloadId = rec.payload?.id;
  return `${rec.table}::${String(payloadId ?? rec.id)}`;
}

/**
 * Momento de encolado. `queuedAt` es el dato fiable; las entradas antiguas no lo
 * tienen y lo llevan como sufijo numérico del id (`tabla:fila[:del]:timestamp`).
 */
export function recordTimeOf(rec: RetryRecord): number {
  if (typeof rec.queuedAt === 'number' && Number.isFinite(rec.queuedAt)) {
    return rec.queuedAt;
  }
  const match = /:(\d+)$/.exec(rec.id);
  return match ? Number(match[1]) : 0;
}

export interface DedupeResult {
  records: RetryRecord[];
  removed: string[];
}

/** Deja una sola entrada por fila (la más nueva), preservando el orden. */
export function dedupeRecords(records: readonly RetryRecord[]): DedupeResult {
  const winner = new Map<string, number>();

  records.forEach((rec, index) => {
    const key = rowKeyOf(rec);
    const current = winner.get(key);
    if (current === undefined || recordTimeOf(records[current]) <= recordTimeOf(rec)) {
      winner.set(key, index);
    }
  });

  const kept = new Set(winner.values());
  const out: RetryRecord[] = [];
  const removed: string[] = [];
  records.forEach((rec, index) => {
    if (kept.has(index)) out.push(rec);
    else removed.push(rec.id);
  });

  return { records: out, removed };
}
