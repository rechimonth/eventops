import type { Database } from '@nozbe/watermelondb';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { TENANT_STORAGE_KEYS, TENANT_STORAGE_PREFIXES } from './localTenant';
import { fieldEncryptionEnabled, restoreFieldEncryptionRecoveryCode, sealPortableBackupPayload, openPortableBackupWithRecoveryCode, sealQueuePayloadWithRecoveryCode, exportFieldEncryptionRecoveryCode, validateFieldEnvelopesWithRecoveryCode } from './keyStore';
import { sealExistingRows } from './sealExisting';
import {
  createBackupCounts,
  createLocalBackupFile,
  inspectLocalBackupFile,
  openLocalBackupFile,
  validateLocalBackupPayload,
  LOCAL_BACKUP_TABLES,
  type BackupRawRecord,
  type BackupTable,
  type LocalBackupPayload,
} from './backupFormat';
import type { EncryptedDataStore } from './keyRecoveryGuard';
import { isSealedPayload, sealPayload } from '../sync/queueCrypto';
import { acquireLocalMaintenance, serializeLocalMaintenance } from './localMaintenance';

const LAST_PULLED_AT_KEY = '__watermelon_last_pulled_at';
const LAST_PULLED_SCHEMA_VERSION_KEY = '__watermelon_last_pulled_schema_version';

const RETRY_QUEUE_KEYS = ['@eventops/retry-queue', '@eventops/retry-dead-letter'] as const;
const MEMBERS_OUTBOX_KEYS = ['@eventops/members-outbox', '@eventops/members-outbox-dead'] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Convert pre-HITO-55 plaintext queue payloads into the same AES-GCM envelope
 * used by the live queue readers. Already sealed envelopes are preserved.
 */
export function sealOfflineQueueSnapshots(
  entries: Record<string, string>,
  seal: (table: string, payload: unknown) => unknown,
): void {
  for (const key of RETRY_QUEUE_KEYS) {
    const raw = entries[key];
    if (raw === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('La cola offline ' + key + ' contiene JSON dañado; no se puede incluir/restaurar sin riesgo.');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('La cola offline ' + key + ' no tiene el formato esperado.');
    }
    // audit_logs is server-side/pull-only and cannot be queued for writes.
    const knownTables = new Set<string>(['events', 'guests', 'providers', 'budget_items', 'timeline_nodes']);
    const normalized = parsed.map((item) => {
      if (!isPlainRecord(item)) {
        throw new Error('La cola offline ' + key + ' contiene una operación inválida.');
      }
      const table = item.table;
      if (
        typeof item.id !== 'string' || !item.id ||
        typeof table !== 'string' || !knownTables.has(table) ||
        (item.op !== 'upsert' && item.op !== 'soft-delete') ||
        !Number.isInteger(item.attempts) || Number(item.attempts) < 0 ||
        typeof item.nextRetryAt !== 'number' || !Number.isFinite(item.nextRetryAt) ||
        !Object.prototype.hasOwnProperty.call(item, 'payload') ||
        !isPlainRecord(item.payload)
      ) {
        throw new Error('La cola offline ' + key + ' contiene un registro incompleto o fuera de alcance.');
      }
      const payload = isSealedPayload(item.payload) ? item.payload : seal(table, item.payload);
      if (!isSealedPayload(payload)) {
        throw new Error('No se pudo cifrar el payload de la cola offline ' + key + '.');
      }
      return { ...item, payload };
    });
    entries[key] = JSON.stringify(normalized);
  }

  for (const key of MEMBERS_OUTBOX_KEYS) {
    const raw = entries[key];
    if (raw === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('La cola offline ' + key + ' contiene JSON dañado; no se puede incluir/restaurar sin riesgo.');
    }
    if (isSealedPayload(parsed)) continue;
    if (!isPlainRecord(parsed)) {
      throw new Error('La cola offline ' + key + ' no tiene el formato esperado.');
    }
    entries[key] = JSON.stringify(seal('event_members', parsed));
  }
}



interface RawModel {
  _raw: Record<string, unknown> & { id?: string; _status?: string };
  prepareDestroyPermanently(): unknown;
}

interface RawCollection {
  query(): { fetch(): Promise<RawModel[]> };
  find(id: string): Promise<RawModel>;
  prepareCreateFromDirtyRaw(raw: Record<string, unknown>): unknown;
}

type LocalDatabase = Omit<Database, 'get' | 'adapter'> & {
  get(table: string): RawCollection;
  adapter: Database['adapter'] & {
    getDeletedRecords(table: string): Promise<string[]>;
    removeLocal(key: string): Promise<void>;
    setLocal(key: string, value: string): Promise<void>;
    getLocal(key: string): Promise<string | null | undefined>;
  };
}

interface LocalAsyncStorage extends EncryptedDataStore {
  getAllKeys(): Promise<readonly string[]>;
  multiSet(entries: Array<[string, string]>): Promise<void>;
  multiRemove(keys: string[]): Promise<void>;
};

interface RawLocalSnapshot {
  schemaVersion: number;
  tables: Record<BackupTable, BackupRawRecord[]>;
  deletedRecords: Record<BackupTable, BackupRawRecord[]>;
  asyncStorage: Record<string, string>;
  syncMetadata: {
    lastPulledAt: string | null;
    lastPulledSchemaVersion: string | null;
  };
}

export interface LocalBackupResult {
  fileContents: string;
  fileName: string;
  createdAt: string;
  counts: LocalBackupPayload['counts'];
}

export interface LocalRestoreResult {
  createdAt: string;
  restoredAt: string;
  counts: LocalBackupPayload['counts'];
}

function cloneRaw(value: Record<string, unknown>): BackupRawRecord {
  return JSON.parse(JSON.stringify(value)) as BackupRawRecord;
}

function backupStorageKey(key: string): boolean {
  return TENANT_STORAGE_KEYS.includes(key) ||
    TENANT_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function emptyTables<T>(): Record<BackupTable, T[]> {
  return {
    events: [],
    guests: [],
    providers: [],
    budget_items: [],
    timeline_nodes: [],
    audit_logs: [],
  };
}

export async function captureRawSnapshot(
  db: LocalDatabase,
  store: LocalAsyncStorage,
): Promise<RawLocalSnapshot> {
  return db.read(async () => {
    const tables = emptyTables<BackupRawRecord>();
    const deletedRecords = emptyTables<BackupRawRecord>();

    for (const table of LOCAL_BACKUP_TABLES) {
      const collection = db.get(table);
      const live = await collection.query().fetch();
      tables[table] = live.map((model) => {
        const raw = cloneRaw(model._raw);
        if (raw._status === 'deleted') {
          throw new Error('WatermelonDB devolvió un tombstone en la consulta de registros activos.');
        }
        return raw;
      });

      const deletedIds = await db.adapter.getDeletedRecords(table);
      for (const id of deletedIds) {
        const model = await collection.find(id);
        const raw = cloneRaw(model._raw);
        if (raw._status !== 'deleted') {
          throw new Error('No se pudo leer el estado completo del tombstone ' + table + '#' + id + '.');
        }
        deletedRecords[table].push(raw);
      }
    }

    const allKeys = await store.getAllKeys();
    const eventIds = new Set<string>([
      ...tables.events.map((row) => row.id),
      ...deletedRecords.events.map((row) => row.id),
    ]);
    const includedKeys = allKeys.filter((key) => {
      if (!backupStorageKey(key)) return false;
      const scopedPrefix = TENANT_STORAGE_PREFIXES.find((prefix) => key.startsWith(prefix));
      if (!scopedPrefix) return true;
      const eventId = key.slice(scopedPrefix.length);
      return eventId.length > 0 && !eventId.includes('/') && eventIds.has(eventId);
    });
    const asyncStorage: Record<string, string> = {};
    for (const key of includedKeys) {
      const value = await store.getItem(key);
      if (value !== null) asyncStorage[key] = value;
    }

    const lastPulledAt = await db.adapter.getLocal(LAST_PULLED_AT_KEY);
    const lastPulledSchemaVersion = await db.adapter.getLocal(LAST_PULLED_SCHEMA_VERSION_KEY);

    return {
      schemaVersion: db.schema.version,
      tables,
      deletedRecords,
      asyncStorage,
      syncMetadata: {
        lastPulledAt: lastPulledAt ?? null,
        lastPulledSchemaVersion: lastPulledSchemaVersion ?? null,
      },
    };
  });
}

function makePayload(snapshot: RawLocalSnapshot, userId: string, createdAt: string): LocalBackupPayload {
  return {
    magic: 'EVENTOPS_LOCAL_BACKUP',
    version: 1,
    schemaVersion: snapshot.schemaVersion,
    createdAt,
    createdByUserId: userId,
    tables: snapshot.tables,
    deletedRecords: snapshot.deletedRecords,
    asyncStorage: snapshot.asyncStorage,
    syncMetadata: snapshot.syncMetadata,
    counts: createBackupCounts(snapshot.tables, snapshot.deletedRecords, snapshot.asyncStorage),
  };
}

function validationOptions(userId: string, schemaVersion: number) {
  return {
    schemaVersion,
    ownerUserId: userId,
    allowedAsyncStorageKeys: TENANT_STORAGE_KEYS,
    allowedAsyncStoragePrefixes: TENANT_STORAGE_PREFIXES,
  };
}

async function currentAuthenticatedUserId(): Promise<string> {
  const { supabase } = await import('../lib/supabase');
  const { data, error } = await supabase.auth.getSession();
  if (error) throw new Error('No se pudo verificar la sesión antes del backup.');
  const id = data.session?.user?.id;
  if (!id) throw new Error('Iniciá sesión para crear o restaurar un backup.');
  return id;
}

/**
 * Pauses the app sync loop, headless sync and queue writers before reading or
 * replacing SQLite + AsyncStorage. The caller must return through finally.
 */
export async function withExclusiveLocalMaintenance<T>(work: () => Promise<T>): Promise<T> {
  return serializeLocalMaintenance(async () => {
    const { getSharedLoop } = await import('../sync/sharedLoop');
    const { pauseFullSyncForLocalMaintenance, resumeFullSyncAfterLocalMaintenance } =
      await import('../sync/syncEngine');

    const loop = getSharedLoop();
    let loopPaused = false;
    let releaseGate: (() => void) | null = null;
    let pausedFullSync = false;
    try {
      await loop.pause();
      loopPaused = true;
      await pauseFullSyncForLocalMaintenance();
      pausedFullSync = true;
      releaseGate = await acquireLocalMaintenance();
      return await work();
    } finally {
      releaseGate?.();
      if (pausedFullSync) resumeFullSyncAfterLocalMaintenance();
      if (loopPaused) loop.resume();
    }
  });
}

/**
 * The recovery code is a device-master secret. Only an account that owns
 * every local event may export it through the backup UI; restore remains
 * available to the same owner even on a clean device with no local events.
 */
export async function assertLocalEventsOwnedBy(db: Database, userId: string): Promise<void> {
  const collection = db.get('events');
  const liveEvents = await collection.query().fetch() as unknown as Array<{ ownerId?: string }>;
  const deletedEventIds = await (db.adapter as typeof db.adapter & {
    getDeletedRecords(table: string): Promise<string[]>;
  }).getDeletedRecords('events');
  const deletedEvents = await Promise.all(
    deletedEventIds.map((id) => collection.find(id)),
  ) as unknown as Array<{ ownerId?: string }>;
  const localEvents = [...liveEvents, ...deletedEvents];
  if (localEvents.length === 0 || localEvents.some((event) => event.ownerId !== userId)) {
    throw new Error('Solo el propietario de todos los eventos locales (incluidos los borrados pendientes) puede exportar el código de recuperación.');
  }
}

export async function exportLocalBackupRecoveryCode(): Promise<string> {
  const { withLocalStorageMutation } = await import('./localMaintenance');
  return withLocalStorageMutation(async () => {
    const userId = await currentAuthenticatedUserId();
    const { database } = await import('./database');
    await assertLocalEventsOwnedBy(database, userId);
    return exportFieldEncryptionRecoveryCode();
  });
}

export async function createLocalBackup(): Promise<LocalBackupResult> {
  const { database } = await import('./database');
  if (!fieldEncryptionEnabled()) {
    throw new Error('El cifrado local no está habilitado. No se puede crear un backup seguro.');
  }

  return withExclusiveLocalMaintenance(async () => {
    // Ownership is checked inside the exclusive window and BEFORE sealing or
    // migrating any local record. A manager/staff account cannot trigger
    // ciphertext rewrites as a side effect of a backup attempt.
    const userId = await currentAuthenticatedUserId();
    await assertLocalEventsOwnedBy(database, userId);
    const recoveryCode = await exportFieldEncryptionRecoveryCode();

    const sealReport = await sealExistingRows(database, { store: AsyncStorage, force: true });
    if (sealReport.failed > 0) {
      throw new Error('No se pudo cifrar toda la información legacy. No se creó ningún backup.');
    }

    const snapshot = await captureRawSnapshot(database as unknown as LocalDatabase, AsyncStorage);
    sealOfflineQueueSnapshots(snapshot.asyncStorage, (table, value) => sealPayload(table, value));

    const createdAt = new Date().toISOString();
    const payload = makePayload(snapshot, userId, createdAt);
    // Validate the final document, including owner scope and event references,
    // before persisting any queue migration back to the live device.
    validateFieldEnvelopesWithRecoveryCode(recoveryCode, payload);
    validateLocalBackupPayload(payload, validationOptions(userId, database.schema.version));

    // Persist the queue migration as part of the same exclusive maintenance
    // window, so the device itself no longer keeps legacy PII queue payloads
    // in cleartext after a successful backup.
    const normalizedQueues = [...RETRY_QUEUE_KEYS, ...MEMBERS_OUTBOX_KEYS]
      .filter((key) => snapshot.asyncStorage[key] !== undefined)
      .map((key) => [key, snapshot.asyncStorage[key]] as [string, string]);
    if (normalizedQueues.length > 0) await AsyncStorage.multiSet(normalizedQueues);

    const finalUserId = await currentAuthenticatedUserId();
    if (finalUserId !== userId) {
      throw new Error('La sesión cambió durante la creación del backup. No se exportó ningún archivo.');
    }
    const fileContents = createLocalBackupFile(payload, {
      seal: sealPortableBackupPayload,
    });

    const stamp = createdAt.replace(/[:.]/g, '-');
    return {
      fileContents,
      fileName: 'eventops-local-backup-' + stamp + '.eobak',
      createdAt,
      counts: payload.counts,
    };
  });
}

export async function replaceDatabaseSnapshot(
  db: LocalDatabase,
  snapshot: Pick<RawLocalSnapshot, 'tables' | 'deletedRecords' | 'syncMetadata'>,
): Promise<void> {
  await db.write(async () => {
    const destroyOperations: unknown[] = [];
    const createOperations: unknown[] = [];

    for (const table of LOCAL_BACKUP_TABLES) {
      const collection = db.get(table);
      const live = await collection.query().fetch();
      for (const model of live) destroyOperations.push(model.prepareDestroyPermanently());

      const existingDeletedIds = await db.adapter.getDeletedRecords(table);
      for (const id of existingDeletedIds) {
        const model = await collection.find(id);
        destroyOperations.push(model.prepareDestroyPermanently());
      }
    }

    for (const table of LOCAL_BACKUP_TABLES) {
      const collection = db.get(table);
      for (const raw of snapshot.tables[table]) {
        createOperations.push(collection.prepareCreateFromDirtyRaw(raw));
      }
      for (const raw of snapshot.deletedRecords[table]) {
        createOperations.push(collection.prepareCreateFromDirtyRaw(raw));
      }
    }

    const allOperations = [...destroyOperations, ...createOperations] as never[];
    if (allOperations.length > 0) await db.batch(...allOperations);

    if (snapshot.syncMetadata.lastPulledAt === null) {
      await db.adapter.removeLocal(LAST_PULLED_AT_KEY);
    } else {
      await db.adapter.setLocal(LAST_PULLED_AT_KEY, snapshot.syncMetadata.lastPulledAt);
    }
    if (snapshot.syncMetadata.lastPulledSchemaVersion === null) {
      await db.adapter.removeLocal(LAST_PULLED_SCHEMA_VERSION_KEY);
    } else {
      await db.adapter.setLocal(
        LAST_PULLED_SCHEMA_VERSION_KEY,
        snapshot.syncMetadata.lastPulledSchemaVersion,
      );
    }
  });
}

export async function replaceTenantStorage(
  store: LocalAsyncStorage,
  entries: Record<string, string>,
): Promise<void> {
  const existing = (await store.getAllKeys()).filter(backupStorageKey);
  const keep = new Set(Object.keys(entries));
  const remove = existing.filter((key) => !keep.has(key));
  if (remove.length > 0) await store.multiRemove(remove);
  const pairs = Object.entries(entries);
  if (pairs.length > 0) await store.multiSet(pairs);
}

export async function restoreLocalBackup(
  fileContents: string,
  recoveryCode: string,
): Promise<LocalRestoreResult> {
  const userId = await currentAuthenticatedUserId();
  const { database } = await import('./database');
  const file = inspectLocalBackupFile(fileContents);
  const payload = openLocalBackupFile(fileContents, {
    open: (envelope) => openPortableBackupWithRecoveryCode(recoveryCode, envelope),
  });
  // Legacy backups might contain plaintext queue payloads inside the outer
  // encrypted envelope. Seal them with the imported key before any local
  // database or AsyncStorage mutation takes place.
  sealOfflineQueueSnapshots(payload.asyncStorage, (table, value) =>
    sealQueuePayloadWithRecoveryCode(recoveryCode, table, value),
  );
  validateLocalBackupPayload(payload, validationOptions(userId, database.schema.version));
  validateFieldEnvelopesWithRecoveryCode(recoveryCode, payload);

  return withExclusiveLocalMaintenance(async () => {
    // Re-check the account after acquiring exclusivity; the session may have
    // changed while the file was being selected/decrypted.
    const lockedUserId = await currentAuthenticatedUserId();
    if (lockedUserId !== userId || payload.createdByUserId !== lockedUserId) {
      throw new Error('La sesión cambió durante la restauración. No se modificó el almacenamiento local.');
    }
    const db = database as unknown as LocalDatabase;
    const before = await captureRawSnapshot(db, AsyncStorage);
    let databaseChanged = false;
    let storageChanged = false;

    try {
      databaseChanged = true;
      await replaceDatabaseSnapshot(db, payload);

      storageChanged = true;
      await replaceTenantStorage(AsyncStorage, payload.asyncStorage);

      await restoreFieldEncryptionRecoveryCode(recoveryCode, {
        probeExistingEncryptedData: async () => ({
          table: 'eventops_local_backup',
          column: 'v1',
          envelope: file.envelope,
        }),
      });
    } catch (error) {
      const rollbackErrors: string[] = [];
      if (databaseChanged) {
        try {
          await replaceDatabaseSnapshot(db, before);
        } catch (caught) {
          rollbackErrors.push('SQLite: ' + (caught instanceof Error ? caught.message : String(caught)));
        }
      }
      if (storageChanged) {
        try {
          await replaceTenantStorage(AsyncStorage, before.asyncStorage);
        } catch (caught) {
          rollbackErrors.push('AsyncStorage: ' + (caught instanceof Error ? caught.message : String(caught)));
        }
      }
      const rollbackError = rollbackErrors.length > 0 ? new Error(rollbackErrors.join('; ')) : null;
      if (rollbackError) {
        throw new Error(
          'La restauración falló y la reversión automática también falló. Conservá el archivo de backup y no uses la app hasta recuperar el almacenamiento local. Causa: ' +
            (rollbackError instanceof Error ? rollbackError.message : String(rollbackError)),
        );
      }
      throw error;
    }

    return {
      createdAt: payload.createdAt,
      restoredAt: new Date().toISOString(),
      counts: payload.counts,
    };
  });
}
