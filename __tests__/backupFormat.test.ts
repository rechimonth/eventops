import {
  createBackupCounts,
  createLocalBackupFile,
  inspectLocalBackupFile,
  openLocalBackupFile,
  validateLocalBackupPayload,
  LOCAL_BACKUP_MAGIC,
  LOCAL_BACKUP_VERSION,
  type BackupCipher,
  type BackupRawRecord,
  type BackupTable,
  type LocalBackupPayload,
} from '../src/db/backupFormat';
import { aadFor, createFieldCipher } from '../src/db/fieldCrypto';

const KEY = new Uint8Array(32).fill(0x41);
const IV = (n: number) => new Uint8Array(n).fill(0x27);
const AAD = aadFor('eventops_local_backup', 'v1');
const cipher = createFieldCipher(KEY, IV);
const backupCipher: BackupCipher = {
  seal: (plaintext) => cipher.seal(plaintext, AAD),
  open: (envelope) => cipher.open(envelope, AAD),
};

function sealed(table: string, column: string, value: string): string {
  return cipher.seal(value, aadFor(table, column));
}

function emptyTableMap(): Record<BackupTable, BackupRawRecord[]> {
  return {
    events: [],
    guests: [],
    providers: [],
    budget_items: [],
    timeline_nodes: [],
    audit_logs: [],
  };
}

function payload(): LocalBackupPayload {
  const tables = emptyTableMap();
  const deletedRecords = emptyTableMap();
  tables.events.push({
    id: 'event-1',
    _status: 'synced',
    _changed: '',
    owner_id: 'owner-1',
    name: 'Boda',
    venue: sealed('events', 'venue', 'Salón Norte'),
  });
  tables.guests.push({
    id: 'guest-1',
    _status: 'updated',
    _changed: 'rsvp_status',
    event_id: 'event-1',
    full_name: sealed('guests', 'full_name', 'Ana Pérez'),
    phone: sealed('guests', 'phone', '+54 11 5555 0000'),
    invite_slug: sealed('guests', 'invite_slug', 'slug-ana-123'),
    dietary: sealed('guests', 'dietary', 'sin gluten'),
  });
  deletedRecords.guests.push({
    id: 'guest-deleted',
    _status: 'deleted',
    _changed: 'is_deleted',
    event_id: 'event-1',
    full_name: sealed('guests', 'full_name', 'Invitado eliminado'),
    phone: null,
    invite_slug: null,
    dietary: null,
  });
  const asyncStorage = {
    '@eventops/retry-queue': JSON.stringify([{ id: 'retry-1' }]),
    '@eventops/members-cache/event-1': JSON.stringify({ v: 1, members: [] }),
  };
  return {
    magic: LOCAL_BACKUP_MAGIC,
    version: LOCAL_BACKUP_VERSION,
    schemaVersion: 5,
    createdAt: '2026-12-23T21:00:00.000Z',
    createdByUserId: 'owner-1',
    tables,
    deletedRecords,
    asyncStorage,
    syncMetadata: {
      lastPulledAt: '1766523600000',
      lastPulledSchemaVersion: '5',
    },
    counts: createBackupCounts(tables, deletedRecords, asyncStorage),
  };
}

const options = {
  schemaVersion: 5,
  ownerUserId: 'owner-1',
  allowedAsyncStorageKeys: [
    '@eventops/retry-queue',
    '@eventops/retry-dead-letter',
    '@eventops/members-outbox',
    '@eventops/members-outbox-dead',
    '@eventops/pending-invite',
  ],
  allowedAsyncStoragePrefixes: ['@eventops/members-cache/'],
};

describe('formato cifrado de backup local', () => {
  test('cifra y abre un backup preservando estados, tombstones, colas y cursor', () => {
    const original = payload();
    const file = createLocalBackupFile(original, backupCipher);
    const header = inspectLocalBackupFile(file);
    expect(header.magic).toBe(LOCAL_BACKUP_MAGIC);
    expect(header.algorithm).toBe('AES-256-GCM');
    expect(file).not.toContain('Ana Pérez');
    expect(file).not.toContain('+54 11 5555 0000');

    const restored = openLocalBackupFile(file, backupCipher);
    validateLocalBackupPayload(restored, options);
    expect(restored.tables.guests[0]._status).toBe('updated');
    expect(restored.tables.guests[0]._changed).toBe('rsvp_status');
    expect(restored.deletedRecords.guests[0]._status).toBe('deleted');
    expect(restored.asyncStorage).toEqual(original.asyncStorage);
    expect(restored.syncMetadata.lastPulledAt).toBe(original.syncMetadata.lastPulledAt);
    expect(restored.counts).toEqual({ records: 2, tombstones: 1, asyncStorageKeys: 2 });
  });

  test('rechaza una clave de recuperación incorrecta', () => {
    const wrong = createFieldCipher(new Uint8Array(32).fill(0x42), IV);
    const file = createLocalBackupFile(payload(), backupCipher);
    expect(() => openLocalBackupFile(file, {
      open: (envelope) => wrong.open(envelope, AAD),
    })).toThrow(/No se pudo autenticar/);
  });

  test('rechaza un sobre alterado antes de exponer cualquier contenido', () => {
    const file = createLocalBackupFile(payload(), backupCipher);
    const parsed = JSON.parse(file) as { envelope: string };
    const parts = parsed.envelope.split('.');
    parts[1] = (parts[1][0] === 'A' ? 'B' : 'A') + parts[1].slice(1);
    parsed.envelope = parts.join('.');
    expect(() => openLocalBackupFile(JSON.stringify(parsed), backupCipher)).toThrow(/autenticar/);
  });

  test('rechaza otro usuario aunque el archivo esté autenticado', () => {
    const candidate = payload();
    candidate.createdByUserId = 'owner-2';
    expect(() => validateLocalBackupPayload(candidate, options)).toThrow(/no pertenece al usuario/);
  });

  test('rechaza cachés de colaboradores de eventos ausentes del backup', () => {
    const candidate = payload();
    candidate.asyncStorage['@eventops/members-cache/foreign-event'] =
      JSON.stringify({ v: 1, savedAt: Date.now(), members: [] });
    candidate.counts.asyncStorageKeys += 1;
    expect(() => validateLocalBackupPayload(candidate, options))
      .toThrow(/caché de colaboradores referencia un evento ausente/);
  });

  test('rechaza una versión de esquema diferente', () => {
    const candidate = payload();
    candidate.schemaVersion = 6;
    expect(() => validateLocalBackupPayload(candidate, options)).toThrow(/schema incompatible/);
  });

  test('rechaza datos sensibles en texto plano', () => {
    const candidate = payload();
    candidate.tables.guests[0].phone = '+54 11 5555 0000';
    expect(() => validateLocalBackupPayload(candidate, options)).toThrow(/no está cifrado/);
  });

  test('rechaza una fecha externa alterada que no coincide con la fecha autenticada', () => {
    const file = createLocalBackupFile(payload(), backupCipher);
    const parsed = JSON.parse(file);
    parsed.createdAt = '2027-01-01T00:00:00.000Z';
    expect(() => openLocalBackupFile(JSON.stringify(parsed), backupCipher))
      .toThrow(/fecha externa del contenedor no coincide/);
  });

  test('rechaza un archivo que incluya la sesión o claves fuera del alcance', () => {
    const candidate = payload();
    candidate.asyncStorage['@eventops/auth/token'] = 'token-secreto';
    candidate.counts.asyncStorageKeys += 1;
    expect(() => validateLocalBackupPayload(candidate, options)).toThrow(/fuera del alcance/);
  });

  test('rechaza IDs duplicados y contadores adulterados', () => {
    const duplicate = payload();
    duplicate.tables.guests.push({ ...duplicate.tables.guests[0] });
    duplicate.counts.records += 1;
    expect(() => validateLocalBackupPayload(duplicate, options)).toThrow(/ID duplicado/);

    const inconsistent = payload();
    inconsistent.counts.records += 1;
    expect(() => validateLocalBackupPayload(inconsistent, options)).toThrow(/contadores no coinciden/);
  });

  test('rechaza tombstones sin su evento padre y estados de tombstone incorrectos', () => {
    const missingParent = payload();
    missingParent.deletedRecords.guests[0].event_id = 'missing-event';
    expect(() => validateLocalBackupPayload(missingParent, options)).toThrow(/evento ausente/);

    const invalidStatus = payload();
    invalidStatus.deletedRecords.guests[0]._status = 'updated';
    expect(() => validateLocalBackupPayload(invalidStatus, options)).toThrow(/estado de tombstone/);
  });

  test('rechaza un contenedor con magic o algoritmo incorrecto', () => {
    const parsed = JSON.parse(createLocalBackupFile(payload(), backupCipher));
    parsed.magic = 'OTHER';
    expect(() => inspectLocalBackupFile(JSON.stringify(parsed))).toThrow(/firma/);
    parsed.magic = LOCAL_BACKUP_MAGIC;
    parsed.algorithm = 'AES-CBC';
    expect(() => inspectLocalBackupFile(JSON.stringify(parsed))).toThrow(/algoritmo/);
  });

  test('los cursores deben ser enteros en forma de string o null', () => {
    const candidate = payload();
    candidate.syncMetadata.lastPulledAt = 'yesterday';
    expect(() => validateLocalBackupPayload(candidate, options)).toThrow(/metadata de sincronización/);
  });
});
