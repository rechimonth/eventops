// HITO 27: recuperación de la cuarentena (dead-letter).
//
// Hasta el HITO 26 un cambio que agotaba MAX_ATTEMPTS quedaba en la lista de
// cuarentena y solo se contaba en la UI: nunca se reintentaba y la única salida
// era descartarlo en silencio. Esto es lógica pura (sin AsyncStorage ni
// Supabase) para decidir qué registros vuelven a la cola y cuáles se descartan.
//
// Reglas:
// - Reintentar REINICIA `attempts` a 0 y fija `nextRetryAt = now`; si no, el
//   drenaje los vería como agotados (`attempts < MAX_ATTEMPTS`) y volverían a
//   caer en cuarentena sin un solo intento real.
// - Reintentar NUNCA duplica: un id que ya está en la cola activa se omite y se
//   reporta en `skipped`.
// - Descartar exige ids explícitos; no existe un "vaciar todo" implícito.

import type { RetryRecord } from './retryDrain';
import { recordTimeOf, rowKeyOf } from './queueDedupe';

export interface RequeueResult {
  active: RetryRecord[];
  dead: RetryRecord[];
  requeued: string[];
  skipped: string[];
}

export interface DiscardResult {
  dead: RetryRecord[];
  discarded: string[];
}

/**
 * Devuelve registros de la cuarentena a la cola activa, listos para el próximo
 * drenaje. `ids` indefinido selecciona toda la cuarentena.
 */
export function requeueDeadLetters(
  dead: RetryRecord[],
  active: RetryRecord[],
  now: number,
  ids?: string[],
): RequeueResult {
  const wanted = ids ? new Set(ids) : null;

  const requeued: string[] = [];
  const skipped: string[] = [];
  let nextActive = [...active];
  const remaining: RetryRecord[] = [];

  for (const rec of dead) {
    if (wanted && !wanted.has(rec.id)) {
      remaining.push(rec);
      continue;
    }

    // HITO 28: la deduplicación es por fila, no por id de entrada. Si la cola
    // activa ya tiene la misma fila con un payload igual o más nuevo, el
    // registro en cuarentena no aporta nada y se omite (sus intentos quedan
    // intactos). Si el de cuarentena es más nuevo, reemplaza al activo.
    const key = rowKeyOf(rec);
    const sameRow = nextActive.filter((r) => rowKeyOf(r) === key);
    if (sameRow.length > 0) {
      const newestActive = Math.max(...sameRow.map(recordTimeOf));
      if (newestActive >= recordTimeOf(rec)) {
        skipped.push(rec.id);
        remaining.push(rec);
        continue;
      }
      nextActive = nextActive.filter((r) => rowKeyOf(r) !== key);
    }

    nextActive.push({ ...rec, attempts: 0, nextRetryAt: now });
    requeued.push(rec.id);
  }

  return { active: nextActive, dead: remaining, requeued, skipped };
}

/**
 * Quita registros de la cuarentena de forma explícita. Sin ids no hace nada:
 * el descarte masivo accidental es justo lo que este módulo evita.
 */
export function discardDeadLetters(dead: RetryRecord[], ids: string[]): DiscardResult {
  if (ids.length === 0) return { dead, discarded: [] };

  const wanted = new Set(ids);
  const discarded: string[] = [];
  const remaining = dead.filter((rec) => {
    if (!wanted.has(rec.id)) return true;
    discarded.push(rec.id);
    return false;
  });

  return { dead: remaining, discarded };
}
