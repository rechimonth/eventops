import type { Database } from '@nozbe/watermelondb';
import { SENSITIVE_COLUMNS, isSealed } from './fieldCrypto';

export interface EncryptedDataStore {
  getItem(key: string): Promise<string | null>;
}

interface RawModel {
  _raw?: Record<string, unknown>;
}

export const ENCRYPTED_QUEUE_KEYS = [
  '@eventops/retry-queue',
  '@eventops/retry-dead-letter',
  '@eventops/members-outbox',
  '@eventops/members-outbox-dead',
] as const;

function containsSealedEnvelope(value: unknown): boolean {
  if (isSealed(value)) return true;
  if (Array.isArray(value)) return value.some(containsSealedEnvelope);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value as Record<string, unknown>).some(containsSealedEnvelope);
}

/**
 * Inspects only local ciphertext markers. It never reads model decorators,
 * returns personal data, logs payloads, or mutates the database/queues.
 *
 * A failed inspection must be treated as an error by the caller: generating a
 * new data key without knowing whether ciphertext exists could strand data.
 */
export async function hasExistingEncryptedData(
  db: Database,
  store: EncryptedDataStore,
): Promise<boolean> {
  for (const [table, columns] of Object.entries(SENSITIVE_COLUMNS)) {
    const rows = (await db.get(table).query().fetch()) as unknown as RawModel[];
    for (const row of rows) {
      const raw = row?._raw;
      if (!raw) continue;
      for (const column of columns) {
        if (isSealed(raw[column])) return true;
      }
    }
  }

  for (const key of ENCRYPTED_QUEUE_KEYS) {
    const raw = await store.getItem(key);
    if (!raw) continue;
    try {
      if (containsSealedEnvelope(JSON.parse(raw))) return true;
    } catch {
      // A malformed queue containing an encryption marker is still evidence
      // that data may depend on the missing key. Fail closed rather than reset.
      if (raw.includes('enc1.')) return true;
    }
  }

  return false;
}
