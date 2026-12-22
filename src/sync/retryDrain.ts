// HITO 4: drenaje efectivo de la cola de reintentos.
// Lógica pura e inyectable (sin AsyncStorage ni Supabase) para poder testearla en
// CI. La cola real y el cliente real se cablean en RetryQueue.ts / SyncSemaphore.
//
// Reglas:
// - Se procesa cada registro vencido una sola vez.
// - Éxito => se elimina de la cola.
// - Fallo con intentos restantes => se reprograma con backoff exponencial.
// - Fallo al agotar MAX_ATTEMPTS => pasa a "dead-letter" (visible, NO se descarta
//   en silencio) y se quita de la cola activa.
// - 'upsert' sube la fila completa; 'soft-delete' hace update { is_deleted: true }
//   (nunca DELETE real, coherente con el motor de sync).

import { MAX_ATTEMPTS, scheduleNextPure } from './backoff';
import { orderRecordsForDrain } from './pushOrder';

export type RetryOp = 'upsert' | 'soft-delete';

export interface RetryRecord {
  id: string; // id único de la entrada de cola
  table: string;
  op: RetryOp;
  payload: any; // fila completa para 'upsert'; { id } para 'soft-delete'
  attempts: number;
  nextRetryAt: number;
  /** HITO 28: momento de encolado; desempata dedupe por fila. */
  queuedAt?: number;
}

// Almacén de la cola. Lo implementa RetryQueue.ts sobre AsyncStorage.
export interface RetryStore {
  due(now: number): Promise<RetryRecord[]>;
  remove(id: string): Promise<void>;
  reschedule(rec: RetryRecord): Promise<void>;
  deadLetter(rec: RetryRecord): Promise<void>;
}

// Cliente de escritura remota. Lo implementa el adaptador de Supabase.
export interface RetryClient {
  upsert(table: string, row: any): Promise<{ error: unknown }>;
  softDelete(
    table: string,
    id: string,
    patch: { is_deleted: true; updated_at: string; last_write_at: string },
  ): Promise<{ error: unknown }>;
}

export interface DrainError {
  id: string;
  table: string;
  op: RetryOp;
  error: unknown;
}

export interface DrainResult {
  attempted: number;
  succeeded: number;
  rescheduled: number;
  deadLettered: number;
  errors: DrainError[];
}

function rowIdOf(rec: RetryRecord): string {
  const payloadId = rec.payload?.id;
  return String(payloadId ?? rec.id);
}

async function applyRecord(
  client: RetryClient,
  rec: RetryRecord,
  now: number,
): Promise<{ error: unknown }> {
  if (rec.op === 'soft-delete') {
    const iso = new Date(now).toISOString();
    return client.softDelete(rec.table, rowIdOf(rec), {
      is_deleted: true,
      updated_at: iso,
      last_write_at: iso,
    });
  }
  return client.upsert(rec.table, rec.payload);
}

export async function drainRetryQueue(
  store: RetryStore,
  client: RetryClient,
  now: number = Date.now(),
): Promise<DrainResult> {
  const result: DrainResult = {
    attempted: 0,
    succeeded: 0,
    rescheduled: 0,
    deadLettered: 0,
    errors: [],
  };

  // HITO 42: padre → hijo también en el drenaje. Si un alta de evento y su
  // invitado quedaron encoladas, reintentar el invitado primero gasta intentos
  // contra una FK inexistente (y con MAX_ATTEMPTS acotado puede ir a cuarentena
  // antes de que el padre suba).
  for (const rec of orderRecordsForDrain(await store.due(now))) {
    result.attempted += 1;

    let error: unknown = null;
    try {
      ({ error } = await applyRecord(client, rec, now));
    } catch (thrown) {
      error = thrown;
    }

    if (!error) {
      await store.remove(rec.id);
      result.succeeded += 1;
      continue;
    }

    result.errors.push({ id: rec.id, table: rec.table, op: rec.op, error });

    if (rec.attempts + 1 >= MAX_ATTEMPTS) {
      await store.deadLetter(rec);
      result.deadLettered += 1;
    } else {
      await store.reschedule(scheduleNextPure(rec, now));
      result.rescheduled += 1;
    }
  }

  return result;
}
