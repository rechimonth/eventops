import AsyncStorage from '@react-native-async-storage/async-storage';
import { MAX_ATTEMPTS } from './backoff';
import type { RetryRecord, RetryStore } from './retryDrain';
import {
  discardDeadLetters as discardPure,
  requeueDeadLetters as requeuePure,
} from './deadLetter';
import { dedupeRecords } from './queueDedupe';
import { openPayload, sealPayload } from './queueCrypto';

// HITO 4: cola de reintentos persistente (dead-letter queue) sobre AsyncStorage.
// Los cambios que fallan NO se pierden: se encolan y el drenaje (retryDrain.ts)
// los reintenta con backoff. Al agotar MAX_ATTEMPTS pasan a una lista de
// "dead-letter" visible para diagnóstico; nunca se descartan en silencio.
export { MAX_ATTEMPTS };
export type { RetryRecord, RetryOp } from './retryDrain';

export const RETRY_QUEUE_KEY = '@eventops/retry-queue';
export const RETRY_DEAD_KEY = '@eventops/retry-dead-letter';
const KEY = RETRY_QUEUE_KEY;
const DEAD_KEY = RETRY_DEAD_KEY;

// HITO 55: el payload se guarda sellado y se abre al leer, en el borde de
// AsyncStorage. El resto de la cola (dedupe, orden, drenaje, UI de cuarentena)
// sigue viendo el registro con su payload en claro, sin cambios.
async function readList(key: string): Promise<RetryRecord[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await AsyncStorage.getItem(key)) ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: RetryRecord[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as RetryRecord;
    const opened = openPayload(String(rec.table ?? ''), rec.payload);
    out.push(
      opened.locked
        ? { ...rec, payload: opened.payload, payloadLocked: true }
        : { ...rec, payload: opened.payload },
    );
  }
  return out;
}

async function writeList(key: string, q: RetryRecord[]) {
  const stored = q.map((rec) => {
    const { payloadLocked: _locked, ...rest } = rec;
    return { ...rest, payload: sealPayload(String(rest.table ?? ''), rest.payload) };
  });
  await AsyncStorage.setItem(key, JSON.stringify(stored));
}

const load = () => readList(KEY);
const save = (q: RetryRecord[]) => writeList(KEY, q);
const loadDead = () => readList(DEAD_KEY);
const saveDead = (q: RetryRecord[]) => writeList(DEAD_KEY, q);

// HITO 98: las mutaciones de la cola son read-modify-write sobre una única clave
// de AsyncStorage. Dos operaciones que se cruzan (el drenaje periódico contra el
// "Reintentar" de la cuarentena, o dos fallos de push encolados casi a la vez)
// leen la MISMA lista base y la segunda escritura pisa a la primera: se pierde
// un cambio offline en silencio. `serialize` encadena cada mutación detrás de la
// anterior para que siempre vea lo ya escrito por la previa.
let mutationTail: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = mutationTail.then(fn, fn);
  // La cadena no se rompe si una operación falla: el error llega al llamador por
  // `run`, y la próxima operación sigue disponible.
  mutationTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function enqueueFailed(rec: RetryRecord) {
  return serialize(async () => {
    const q = await load();
    // HITO 28: una entrada por fila; la nueva reemplaza a las anteriores de la
    // misma fila (payload viejo + intentos viejos). El id de entrada es distinto
    // en cada fallo, así que deduplicar por id no bastaba.
    const candidate: RetryRecord = { ...rec, queuedAt: rec.queuedAt ?? Date.now() };
    const { records } = dedupeRecords([...q, candidate]);
    await save(records);
    return records.length;
  });
}

// Implementación de RetryStore que consume drainRetryQueue().
export const asyncStorageRetryStore: RetryStore = {
  due: (now) =>
    serialize(async () =>
      (await load()).filter((r) => r.nextRetryAt <= now && r.attempts < MAX_ATTEMPTS),
    ),
  remove: (id) =>
    serialize(async () => {
      await save((await load()).filter((r) => r.id !== id));
    }),
  reschedule: (rec) =>
    serialize(async () => {
      await save((await load()).map((r) => (r.id === rec.id ? rec : r)));
    }),
  deadLetter: (rec) =>
    serialize(async () => {
      const [dead, active] = await Promise.all([loadDead(), load()]);
      const candidate: RetryRecord = { ...rec, queuedAt: rec.queuedAt ?? Date.now() };
      await saveDead(dedupeRecords([...dead, candidate]).records);
      await save(active.filter((r) => r.id !== rec.id));
    }),
};

/** HITO 28: repara colas heredadas con varias entradas para la misma fila. */
export function compactQueue(): Promise<{ removed: number }> {
  return serialize(async () => {
    const { records, removed } = dedupeRecords(await load());
    if (removed.length > 0) await save(records);
    return { removed: removed.length };
  });
}

export async function pendingCount() {
  return (await load()).length;
}

export async function deadLetterCount() {
  return (await loadDead()).length;
}

export async function loadDeadLetters() {
  return loadDead();
}

export interface RequeueSummary {
  requeued: number;
  skipped: number;
}

/**
 * Devuelve a la cola activa los registros en cuarentena (todos si `ids` se
 * omite), con `attempts: 0`, para que el próximo drenaje los reintente.
 */
export function requeueDeadLetters(
  ids?: string[],
  now: number = Date.now(),
): Promise<RequeueSummary> {
  return serialize(async () => {
    const [dead, active] = await Promise.all([loadDead(), load()]);
    const result = requeuePure(dead, active, now, ids);

    // La cola activa se escribe primero: si la segunda escritura fallara, el
    // registro quedaría en ambas listas y el drenaje lo reintentaría, en vez de
    // desaparecer de las dos.
    await save(result.active);
    await saveDead(result.dead);

    return { requeued: result.requeued.length, skipped: result.skipped.length };
  });
}

/** Descarta un único registro de la cuarentena. Devuelve si existía. */
export function discardDeadLetter(id: string): Promise<boolean> {
  return serialize(async () => {
    const result = discardPure(await loadDead(), [id]);
    if (result.discarded.length === 0) return false;
    await saveDead(result.dead);
    return true;
  });
}
