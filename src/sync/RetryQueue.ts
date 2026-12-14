import AsyncStorage from '@react-native-async-storage/async-storage';
import { MAX_ATTEMPTS } from './backoff';
import type { RetryRecord, RetryStore } from './retryDrain';

// HITO 4: cola de reintentos persistente (dead-letter queue) sobre AsyncStorage.
// Los cambios que fallan NO se pierden: se encolan y el drenaje (retryDrain.ts)
// los reintenta con backoff. Al agotar MAX_ATTEMPTS pasan a una lista de
// "dead-letter" visible para diagnóstico; nunca se descartan en silencio.
export { MAX_ATTEMPTS };
export type { RetryRecord, RetryOp } from './retryDrain';

const KEY = '@eventops/retry-queue';
const DEAD_KEY = '@eventops/retry-dead-letter';

async function readList(key: string): Promise<RetryRecord[]> {
  try {
    return JSON.parse((await AsyncStorage.getItem(key)) ?? '[]');
  } catch {
    return [];
  }
}

async function writeList(key: string, q: RetryRecord[]) {
  await AsyncStorage.setItem(key, JSON.stringify(q));
}

const load = () => readList(KEY);
const save = (q: RetryRecord[]) => writeList(KEY, q);
const loadDead = () => readList(DEAD_KEY);
const saveDead = (q: RetryRecord[]) => writeList(DEAD_KEY, q);

export async function enqueueFailed(rec: RetryRecord) {
  const q = await load();
  if (!q.find((r) => r.id === rec.id)) q.push(rec);
  await save(q);
  return q.length;
}

// Implementación de RetryStore que consume drainRetryQueue().
export const asyncStorageRetryStore: RetryStore = {
  due: async (now) =>
    (await load()).filter((r) => r.nextRetryAt <= now && r.attempts < MAX_ATTEMPTS),
  remove: async (id) => save((await load()).filter((r) => r.id !== id)),
  reschedule: async (rec) =>
    save((await load()).map((r) => (r.id === rec.id ? rec : r))),
  deadLetter: async (rec) => {
    const dead = await loadDead();
    if (!dead.find((r) => r.id === rec.id)) dead.push(rec);
    await saveDead(dead);
    await save((await load()).filter((r) => r.id !== rec.id));
  },
};

export async function pendingCount() {
  return (await load()).length;
}

export async function deadLetterCount() {
  return (await loadDead()).length;
}

export async function loadDeadLetters() {
  return loadDead();
}

export async function clearDeadLetters() {
  await saveDead([]);
}
