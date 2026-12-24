import type { Database } from '@nozbe/watermelondb';
import { SENSITIVE_COLUMNS, isSealed } from './fieldCrypto';

export interface EncryptedDataStore {
  getItem(key: string): Promise<string | null>;
}

export interface ExistingEncryptedDataProbe {
  /** AAD table name used when the payload was sealed. */
  table: string;
  /** AAD column name used when the payload was sealed. */
  column: string;
  /** Complete authenticated AES-GCM envelope. */
  envelope: string;
  source: 'database' | 'retry-queue' | 'members-outbox';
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

function findQueueEnvelope(value: unknown, tableHint: string, source: ExistingEncryptedDataProbe['source']): ExistingEncryptedDataProbe | null {
  if (isSealed(value)) {
    return tableHint
      ? { table: tableHint, column: 'payload', envelope: value, source }
      : { table: '', column: 'payload', envelope: value, source };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findQueueEnvelope(item, tableHint, source);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;

  const record = value as Record<string, unknown>;
  const ownTable = typeof record.table === 'string' ? record.table : tableHint;
  const marker = record.__eventops_sealed;
  if (isSealed(marker)) {
    return {
      table: ownTable,
      column: 'payload',
      envelope: marker,
      source,
    };
  }

  for (const child of Object.values(record)) {
    const found = findQueueEnvelope(child, ownTable, source);
    if (found) return found;
  }
  return null;
}

/**
 * Returns one authenticated-data candidate without exposing its plaintext.
 * This probe lets recovery validate a supplied key before storing it.
 */
export async function findExistingEncryptedData(
  db: Database,
  store: EncryptedDataStore,
): Promise<ExistingEncryptedDataProbe | null> {
  for (const [table, columns] of Object.entries(SENSITIVE_COLUMNS)) {
    const rows = (await db.get(table).query().fetch()) as unknown as RawModel[];
    for (const row of rows) {
      const raw = row?._raw;
      if (!raw) continue;
      for (const column of columns) {
        const value = raw[column];
        if (isSealed(value)) {
          return { table, column, envelope: value, source: 'database' };
        }
      }
    }
  }

  for (const key of ENCRYPTED_QUEUE_KEYS) {
    const raw = await store.getItem(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const source: ExistingEncryptedDataProbe['source'] =
        key.includes('members-outbox') ? 'members-outbox' : 'retry-queue';
      const tableHint = source === 'members-outbox' ? 'event_members' : '';
      const found = findQueueEnvelope(parsed, tableHint, source);
      if (found) return found;
    } catch {
      // A malformed queue containing an encryption marker still proves that
      // the old key may be required. Returning an unusable probe blocks key
      // creation and requires manual recovery/repair rather than data loss.
      const match = /enc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.exec(raw);
      if (match) {
        return {
          table: '',
          column: 'payload',
          envelope: match[0],
          source: key.includes('members-outbox') ? 'members-outbox' : 'retry-queue',
        };
      }
    }
  }

  return null;
}

export async function hasExistingEncryptedData(
  db: Database,
  store: EncryptedDataStore,
): Promise<boolean> {
  return (await findExistingEncryptedData(db, store)) !== null;
}
