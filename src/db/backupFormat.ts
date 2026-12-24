import { isSealed, SENSITIVE_COLUMNS } from './fieldCrypto';

export const LOCAL_BACKUP_MAGIC = 'EVENTOPS_LOCAL_BACKUP';
export const LOCAL_BACKUP_VERSION = 1;
export const LOCAL_BACKUP_MAX_FILE_CHARS = 30 * 1024 * 1024;
export const LOCAL_BACKUP_MAX_PAYLOAD_CHARS = 20 * 1024 * 1024;

export const LOCAL_BACKUP_TABLES = [
  'events',
  'guests',
  'providers',
  'budget_items',
  'timeline_nodes',
  'audit_logs',
] as const;

export type BackupTable = (typeof LOCAL_BACKUP_TABLES)[number];
export type BackupSyncStatus = 'created' | 'updated' | 'synced' | 'deleted';

export interface BackupRawRecord {
  id: string;
  _status: BackupSyncStatus;
  _changed: string;
  [column: string]: unknown;
}

export interface LocalBackupPayload {
  magic: typeof LOCAL_BACKUP_MAGIC;
  version: typeof LOCAL_BACKUP_VERSION;
  schemaVersion: number;
  createdAt: string;
  createdByUserId: string;
  tables: Record<BackupTable, BackupRawRecord[]>;
  deletedRecords: Record<BackupTable, BackupRawRecord[]>;
  asyncStorage: Record<string, string>;
  syncMetadata: { lastPulledAt: string | null; lastPulledSchemaVersion: string | null };
  counts: {
    records: number;
    tombstones: number;
    asyncStorageKeys: number;
  };
}

export interface LocalBackupFile {
  magic: typeof LOCAL_BACKUP_MAGIC;
  version: typeof LOCAL_BACKUP_VERSION;
  algorithm: 'AES-256-GCM';
  createdAt: string;
  envelope: string;
}

export interface BackupCipher {
  seal(plaintext: string): string;
  open(envelope: string): string;
}

export interface BackupValidationOptions {
  schemaVersion: number;
  ownerUserId: string;
  allowedAsyncStorageKeys: readonly string[];
  allowedAsyncStoragePrefixes: readonly string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(`Backup EventOps inválido: ${message}`);
}

export function createLocalBackupFile(
  payload: LocalBackupPayload,
  cipher: Pick<BackupCipher, 'seal'>,
): string {
  const plaintext = JSON.stringify(payload);
  if (plaintext.length > LOCAL_BACKUP_MAX_PAYLOAD_CHARS) {
    throw new Error('El backup supera el tamaño máximo permitido (20 MB de contenido).');
  }
  const file: LocalBackupFile = {
    magic: LOCAL_BACKUP_MAGIC,
    version: LOCAL_BACKUP_VERSION,
    algorithm: 'AES-256-GCM',
    createdAt: payload.createdAt,
    envelope: cipher.seal(plaintext),
  };
  const serialized = JSON.stringify(file);
  if (serialized.length > LOCAL_BACKUP_MAX_FILE_CHARS) {
    throw new Error('El archivo de backup supera el tamaño máximo permitido.');
  }
  return serialized;
}

export function inspectLocalBackupFile(fileContents: string): LocalBackupFile {
  if (typeof fileContents !== 'string' || fileContents.length === 0) fail('el archivo está vacío');
  if (fileContents.length > LOCAL_BACKUP_MAX_FILE_CHARS) fail('el archivo supera el tamaño máximo permitido');
  let file: unknown;
  try { file = JSON.parse(fileContents); } catch { fail('el contenedor JSON está dañado'); }
  if (!isObject(file)) fail('el contenedor no es un objeto');
  if (file.magic !== LOCAL_BACKUP_MAGIC) fail('la firma del archivo no coincide');
  if (file.version !== LOCAL_BACKUP_VERSION) fail('versión de backup no compatible');
  if (file.algorithm !== 'AES-256-GCM') fail('algoritmo criptográfico no compatible');
  if (typeof file.createdAt !== 'string' || !Number.isFinite(Date.parse(file.createdAt))) fail('fecha del contenedor inválida');
  if (typeof file.envelope !== 'string' || !file.envelope.startsWith('enc1.')) fail('falta el sobre cifrado');
  return file as unknown as LocalBackupFile;
}

export function openLocalBackupFile(
  fileContents: string,
  cipher: Pick<BackupCipher, 'open'>,
): LocalBackupPayload {
  const file = inspectLocalBackupFile(fileContents);
  let plaintext: string;
  try { plaintext = cipher.open(file.envelope); }
  catch { throw new Error('No se pudo autenticar el backup. Verificá el código de recuperación y la integridad del archivo.'); }
  if (plaintext.length > LOCAL_BACKUP_MAX_PAYLOAD_CHARS) fail('el contenido descifrado supera el tamaño máximo');
  let payload: unknown;
  try { payload = JSON.parse(plaintext); } catch { fail('el contenido autenticado no contiene JSON válido'); }
  if (!isObject(payload)) fail('el contenido no es un objeto');
  if (payload.createdAt !== file.createdAt) {
    fail('la fecha externa del contenedor no coincide con la fecha autenticada del backup');
  }
  return payload as unknown as LocalBackupPayload;
}

export function validateLocalBackupPayload(
  payload: LocalBackupPayload,
  options: BackupValidationOptions,
): void {
  if (!isObject(payload)) fail('la carga útil no es un objeto');
  if (payload.magic !== LOCAL_BACKUP_MAGIC) fail('firma interna incorrecta');
  if (payload.version !== LOCAL_BACKUP_VERSION) fail('versión interna no compatible');
  if (payload.schemaVersion !== options.schemaVersion) {
    fail(`schema incompatible (backup v${String(payload.schemaVersion)}, app v${options.schemaVersion})`);
  }
  if (typeof payload.createdAt !== 'string' || !Number.isFinite(Date.parse(payload.createdAt))) {
    fail('fecha de creación inválida');
  }
  if (typeof payload.createdByUserId !== 'string' || payload.createdByUserId !== options.ownerUserId) {
    fail('el backup no pertenece al usuario autenticado');
  }
  if (!isObject(payload.tables) || !isObject(payload.deletedRecords) || !isObject(payload.asyncStorage) || !isObject(payload.syncMetadata)) {
    fail('faltan secciones obligatorias');
  }

  const eventIds = new Set<string>();
  let recordCount = 0;
  let tombstoneCount = 0;

  for (const table of LOCAL_BACKUP_TABLES) {
    const rows = payload.tables[table];
    const tombstones = payload.deletedRecords[table];
    if (!Array.isArray(rows) || !Array.isArray(tombstones)) {
      fail(`faltan filas o tombstones de ${table}`);
    }

    const ids = new Set<string>();
    for (const row of rows) {
      if (!isObject(row)) fail(`fila inválida en ${table}`);
      if (typeof row.id !== 'string' || row.id.length === 0 || row.id.length > 128) {
        fail(`ID inválido en ${table}`);
      }
      if (ids.has(row.id)) fail(`ID duplicado en ${table}`);
      ids.add(row.id);
      if (row._status !== 'created' && row._status !== 'updated' && row._status !== 'synced') {
        fail(`estado de sincronización inválido en ${table}#${row.id}`);
      }
      if (typeof row._changed !== 'string') fail(`marca _changed inválida en ${table}#${row.id}`);
      recordCount += 1;
      if (recordCount > 100000) fail('demasiados registros');
      if (table === 'events') {
        if (typeof row.owner_id !== 'string' || row.owner_id !== options.ownerUserId) {
          fail('el backup contiene un evento que no pertenece al propietario autenticado');
        }
        eventIds.add(row.id);
      }
    }

    for (const row of tombstones) {
      if (!isObject(row)) fail('tombstone inválido en ' + table);
      if (typeof row.id !== 'string' || row.id.length === 0 || row.id.length > 128) fail('ID de tombstone inválido en ' + table);
      if (ids.has(row.id)) fail('el ID ' + row.id + ' aparece como fila y tombstone en ' + table);
      ids.add(row.id);
      if (row._status !== 'deleted' || typeof row._changed !== 'string') fail('estado de tombstone inválido en ' + table + '#' + row.id);
      tombstoneCount += 1;
      if (recordCount + tombstoneCount > 100000) fail('demasiados registros y tombstones');
      if (table === 'events') {
        if (typeof row.owner_id !== 'string' || row.owner_id !== options.ownerUserId) fail('el tombstone de evento no pertenece al propietario autenticado');
        eventIds.add(row.id);
      }
    }
    const sensitive = SENSITIVE_COLUMNS[table] ?? [];
    for (const row of [...rows, ...tombstones]) {
      for (const column of sensitive) {
        const value = row[column];
        if (typeof value === 'string' && value !== '' && !isSealed(value)) fail('el campo sensible ' + table + '.' + column + ' no está cifrado');
      }
    }
  }

  for (const table of ['guests', 'providers', 'budget_items', 'timeline_nodes'] as const) {
    for (const row of [...payload.tables[table], ...payload.deletedRecords[table]]) {
      if (typeof row.event_id !== 'string' || !eventIds.has(row.event_id)) {
        fail(`registro ${table}#${row.id} referencia un evento ausente`);
      }
    }
  }
  for (const row of [...payload.tables.audit_logs, ...payload.deletedRecords.audit_logs]) {
    if (row.event_id !== null && row.event_id !== undefined) {
      if (typeof row.event_id !== 'string' || !eventIds.has(row.event_id)) {
        fail(`auditoría ${row.id} referencia un evento ausente`);
      }
    }
  }

  for (const key of ['lastPulledAt', 'lastPulledSchemaVersion'] as const) {
    const value = payload.syncMetadata[key];
    if (value !== null && typeof value !== 'string') fail('metadata de sincronización inválida');
    if (typeof value === 'string' && !/^\d+$/.test(value)) fail('metadata de sincronización inválida');
  }

  let keyCount = 0;
  let storageChars = 0;
  for (const [key, value] of Object.entries(payload.asyncStorage)) {
    const allowed =
      options.allowedAsyncStorageKeys.includes(key) ||
      options.allowedAsyncStoragePrefixes.some((prefix) => key.startsWith(prefix));
    if (!allowed) fail(`clave AsyncStorage fuera del alcance del backup: ${key}`);
    if (typeof value !== 'string') fail(`valor AsyncStorage inválido: ${key}`);
    const cachePrefix = '@eventops/members-cache/';
    if (key.startsWith(cachePrefix)) {
      const eventId = key.slice(cachePrefix.length);
      if (!eventId || eventId.includes('/') || !eventIds.has(eventId)) {
        fail('la caché de colaboradores referencia un evento ausente del backup');
      }
    }
    storageChars += value.length;
    if (storageChars > 8 * 1024 * 1024) fail('las colas y cachés superan el tamaño permitido');
    keyCount += 1;
  }

  if (!isObject(payload.counts)) fail('faltan los contadores');
  if (
    payload.counts.records !== recordCount ||
    payload.counts.tombstones !== tombstoneCount ||
    payload.counts.asyncStorageKeys !== keyCount
  ) {
    fail('los contadores no coinciden con el contenido');
  }
}

export function createBackupCounts(
  tables: Record<BackupTable, BackupRawRecord[]>,
  deletedRecords: Record<BackupTable, BackupRawRecord[]>,
  asyncStorage: Record<string, string>,
): LocalBackupPayload['counts'] {
  return {
    records: LOCAL_BACKUP_TABLES.reduce((sum, table) => sum + tables[table].length, 0),
    tombstones: LOCAL_BACKUP_TABLES.reduce((sum, table) => sum + deletedRecords[table].length, 0),
    asyncStorageKeys: Object.keys(asyncStorage).length,
  };
}
