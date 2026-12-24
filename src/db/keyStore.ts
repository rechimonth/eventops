// Llave del cifrado en reposo de la base local (HITO 54).
//
// La llave (32 bytes) se guarda como hex en SecureStore, es decir dentro del
// Keychain/Keystore del sistema, igual que la sesión del HITO 50. Nunca toca
// AsyncStorage, el bundle ni el repositorio.
//
// Reglas:
//   * primer arranque sin llave -> se genera con el CSPRNG del sistema.
//   * llave presente y válida  -> se instala tal cual.
//   * llave presente inválida  -> NO se rota: rotarla en silencio convertiría
//     todos los datos cifrados en ilegibles. Se informa `error` y la app sigue
//     sin poder leer lo cifrado hasta que un humano decida.
//   * SecureStore no disponible (web, Expo Go) -> `unavailable`: se sigue en
//     claro, avisando. Es el mismo criterio que la sesión.
//
// La fuente aleatoria es SÍNCRONA porque el decorador de modelos cifra dentro
// de un setter síncrono: `expo-crypto.getRandomBytes` o WebCrypto.

import {
  aadFor,
  createFieldCipher,
  getFieldCipher,
  isSealed,
  KEY_BYTES,
  SENSITIVE_COLUMNS,
  setFieldCipher,
  type FieldCipher,
  type RandomBytes,
} from './fieldCrypto';
import { resolveSecureStore, secureKeyFor, type SecureKVStore } from '../lib/secureSessionStorage';
import { isSealedPayload } from '../sync/queueCrypto';
import { LOCAL_BACKUP_TABLES } from './backupFormat';

export const FIELD_KEY_ID = '@eventops/db-field-key-v1';
export const FIELD_RECOVERY_PREFIX = 'eventops-recovery-v1:';
export const LOCAL_BACKUP_AAD = aadFor('eventops_local_backup', 'v1');

/**
 * Sella un payload de cola con la clave de recuperación del backup sin
 * modificar SecureStore ni el cifrador global. Se usa al preparar una
 * restauración para que colas legacy en claro queden cifradas antes de
 * escribirlas en AsyncStorage.
 */
export function sealQueuePayloadWithRecoveryCode(
  recoveryCode: string,
  table: string,
  payload: unknown,
): { __eventops_sealed: string } | unknown {
  const match = typeof recoveryCode === 'string'
    ? /^eventops-recovery-v1:([0-9a-f]{64})$/i.exec(recoveryCode.trim())
    : null;
  if (!match) throw new Error('Código de recuperación inválido o con formato desconocido');
  const key = keyFromHex(match[1]);
  if (!key) throw new Error('Código de recuperación inválido');

  if (!payload || typeof payload !== 'object') return payload;

  if (
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    Object.keys(payload).length === 1 &&
    typeof (payload as Record<string, unknown>).__eventops_sealed === 'string' &&
    isSealed((payload as Record<string, unknown>).__eventops_sealed)
  ) {
    return payload;
  }

  const random = resolveCryptoRandom();
  if (!random) throw new Error('No hay una fuente aleatoria segura disponible');
  const envelope = createFieldCipher(key, random).seal(
    JSON.stringify(payload),
    aadFor(table, 'payload'),
  );
  return { __eventops_sealed: envelope };
}


/** Cifra el documento completo del backup con la misma clave protegida por SecureStore. */
export function sealPortableBackupPayload(plaintext: string): string {
  const cipher = getFieldCipher();
  if (!cipher || state.status !== 'enabled') {
    throw new Error('El cifrado local debe estar habilitado para crear un backup');
  }
  return cipher.seal(plaintext, LOCAL_BACKUP_AAD);
}

/**
 * Abre un backup usando el código de recuperación sin guardar ni reemplazar
 * todavía la clave de SecureStore. Permite validar usuario y contenido antes
 * de alterar los datos del dispositivo.
 */
/**
 * Verifies every encrypted sensitive value in a restored snapshot before any
 * database mutation. Outer-backup authentication alone is not enough: a
 * structurally valid backup must also contain field envelopes authenticated
 * with their exact table/column AAD under the imported device key.
 */
export function validateFieldEnvelopesWithRecoveryCode(
  recoveryCode: string,
  snapshot: { tables: object; deletedRecords: object },
): void {
  const match = typeof recoveryCode === 'string'
    ? /^eventops-recovery-v1:([0-9a-f]{64})$/i.exec(recoveryCode.trim())
    : null;
  if (!match) throw new Error('Código de recuperación inválido o con formato desconocido');
  const key = keyFromHex(match[1]);
  if (!key) throw new Error('Código de recuperación inválido');
  const random = resolveCryptoRandom();
  if (!random) throw new Error('No hay una fuente aleatoria segura disponible');
  const cipher = createFieldCipher(key, random);

  const liveTables = snapshot.tables as Record<string, Array<Record<string, unknown>>>;
  const deletedTables = snapshot.deletedRecords as Record<string, Array<Record<string, unknown>>>;
  const eventIds = new Set<string>(
    [...(liveTables.events ?? []), ...(deletedTables.events ?? [])]
      .map((row) => row.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
  const createdByUserId = (snapshot as { createdByUserId?: unknown }).createdByUserId;
  const writableRetryTables = new Set<string>([
    'events', 'guests', 'providers', 'budget_items', 'timeline_nodes',
  ]);
  const recordsByTable = new Map<string, Map<string, Record<string, unknown>>>();
  for (const table of LOCAL_BACKUP_TABLES) {
    const rows = [...(liveTables[table] ?? []), ...(deletedTables[table] ?? [])];
    recordsByTable.set(table, new Map(
      rows.filter((row) => typeof row.id === 'string').map((row) => [row.id as string, row]),
    ));
  }

  for (const [table, columns] of Object.entries(SENSITIVE_COLUMNS)) {
    const rows = [
      ...(liveTables[table] ?? []),
      ...(deletedTables[table] ?? []),
    ];
    for (const row of rows) {
      for (const column of columns) {
        const value = row[column];
        if (value === null || value === undefined || value === '') continue;
        if (!isSealed(value)) {
          throw new Error('El campo sensible ' + table + '.' + column + ' no está cifrado.');
        }
        try {
          // Discard the plaintext immediately; it is used only to authenticate
          // GCM and is never returned or logged.
          cipher.open(value, aadFor(table, column));
        } catch {
          throw new Error(
            'No se pudo autenticar el campo sensible ' + table + '.' + column +
            ' del backup. No se modificó el almacenamiento local.',
          );
        }
      }
    }
  }

  const asyncStorage = (snapshot as { asyncStorage?: Record<string, string> }).asyncStorage;
  if (asyncStorage) {
    const knownTables = writableRetryTables;
    for (const queueKey of ['@eventops/retry-queue', '@eventops/retry-dead-letter']) {
      const raw = asyncStorage[queueKey];
      if (raw === undefined) continue;
      let items: unknown;
      try { items = JSON.parse(raw); } catch {
        throw new Error('La cola cifrada ' + queueKey + ' contiene JSON inválido.');
      }
      if (!Array.isArray(items)) throw new Error('La cola cifrada ' + queueKey + ' no tiene una lista válida.');
      for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new Error('La cola cifrada ' + queueKey + ' contiene una operación inválida.');
        }
        const record = item as Record<string, unknown>;
        const table = record.table;
        if (typeof record.id !== 'string' || !record.id ||
            typeof table !== 'string' || !knownTables.has(table) ||
            (record.op !== 'upsert' && record.op !== 'soft-delete') ||
            !Number.isInteger(record.attempts) || Number(record.attempts) < 0 ||
            typeof record.nextRetryAt !== 'number' || !Number.isFinite(record.nextRetryAt) ||
            !isSealedPayload(record.payload)) {
          throw new Error('La cola cifrada ' + queueKey + ' contiene un registro incompleto o fuera de alcance.');
        }
        try {
          const decoded = cipher.open(record.payload.__eventops_sealed, aadFor(table, 'payload'));
          const payload = JSON.parse(decoded) as unknown;
          if (
            !payload || typeof payload !== 'object' || Array.isArray(payload) ||
            typeof (payload as Record<string, unknown>).id !== 'string' ||
            !(payload as Record<string, unknown>).id
          ) {
            throw new Error('payload inválido');
          }
          const row = payload as Record<string, unknown>;
          const tableRows = recordsByTable.get(table);
          const storedRow = tableRows?.get(row.id as string);
          if (!storedRow) {
            throw new Error('el payload referencia una fila que no está en el backup');
          }
          if (record.op === 'soft-delete' && storedRow._status !== 'deleted') {
            throw new Error('la cola soft-delete no coincide con un tombstone del backup');
          }
          if (record.op === 'upsert' && storedRow._status === 'deleted') {
            throw new Error('la cola upsert apunta a un registro eliminado en el backup');
          }
          if (table !== 'events') {
            const eventId = record.op === 'upsert' ? row.event_id : storedRow.event_id;
            if (typeof eventId !== 'string' || !eventIds.has(eventId)) {
              throw new Error('el payload referencia un evento que no está en el backup');
            }
            if (record.op === 'upsert' && storedRow.event_id !== row.event_id) {
              throw new Error('el payload y la fila del backup pertenecen a eventos distintos');
            }
          }
          if (table === 'events' && typeof createdByUserId === 'string') {
            const ownerId = record.op === 'upsert' ? row.owner_id : storedRow.owner_id;
            if (ownerId !== createdByUserId) {
              throw new Error('el payload de evento no pertenece al owner del backup');
            }
          }
        } catch {
          throw new Error('No se pudo autenticar un payload de la cola ' + queueKey + '.');
        }
      }
    }

    for (const queueKey of ['@eventops/members-outbox', '@eventops/members-outbox-dead']) {
      const raw = asyncStorage[queueKey];
      if (raw === undefined) continue;
      let envelope: unknown;
      try { envelope = JSON.parse(raw); } catch {
        throw new Error('El outbox cifrado ' + queueKey + ' contiene JSON inválido.');
      }
      if (!isSealedPayload(envelope)) {
        throw new Error('El outbox ' + queueKey + ' no quedó cifrado antes de restaurar.');
      }
      try {
        const decoded = cipher.open(envelope.__eventops_sealed, aadFor('event_members', 'payload'));
        const snapshotPayload = JSON.parse(decoded) as unknown;
        if (
          !snapshotPayload || typeof snapshotPayload !== 'object' ||
          Array.isArray(snapshotPayload) ||
          (snapshotPayload as Record<string, unknown>).v !== 1 ||
          !Array.isArray((snapshotPayload as Record<string, unknown>).ops)
        ) {
          throw new Error('snapshot inválido');
        }
        const ops = (snapshotPayload as Record<string, unknown>).ops as unknown[];
        for (const op of ops) {
          if (!op || typeof op !== 'object' || Array.isArray(op)) {
            throw new Error('operación inválida');
          }
          const record = op as Record<string, unknown>;
          if (
            typeof record.eventId !== 'string' || !record.eventId.trim() ||
            typeof record.userId !== 'string' || !record.userId.trim() ||
            !['upsert', 'role', 'remove'].includes(String(record.kind)) ||
            typeof record.queuedAt !== 'number' || !Number.isFinite(record.queuedAt) ||
            (record.kind !== 'remove' && !['manager', 'staff'].includes(String(record.role)))
          ) {
            throw new Error('operación incompleta');
          }
          if (!eventIds.has(record.eventId)) {
            throw new Error('el outbox referencia un evento que no está en el backup');
          }
          if (
            record.reason !== undefined &&
            !['offline', 'auth', 'forbidden', 'schema', 'conflict', 'server', 'unknown'].includes(String(record.reason))
          ) {
            throw new Error('motivo inválido');
          }
        }
      } catch {
        throw new Error('No se pudo autenticar o validar el outbox de colaboradores ' + queueKey + '.');
      }
    }
  }
}

export function openPortableBackupWithRecoveryCode(
  recoveryCode: string,
  envelope: string,
): string {
  const match = typeof recoveryCode === 'string'
    ? /^eventops-recovery-v1:([0-9a-f]{64})$/i.exec(recoveryCode.trim())
    : null;
  if (!match) throw new Error('Código de recuperación inválido o con formato desconocido');
  const key = keyFromHex(match[1]);
  if (!key) throw new Error('Código de recuperación inválido');
  const random = resolveCryptoRandom();
  if (!random) throw new Error('No hay una fuente aleatoria segura disponible');
  return createFieldCipher(key, random).open(envelope, LOCAL_BACKUP_AAD);
}


export interface EncryptedDataProbe {
  table: string;
  column: string;
  envelope: string;
}

export type FieldEncryptionStatus = 'unknown' | 'enabled' | 'unavailable' | 'recovery_required' | 'error';

export interface FieldEncryptionState {
  status: FieldEncryptionStatus;
  message?: string;
}

export interface InitFieldEncryptionDeps {
  /** Almacén cifrado; por defecto `expo-secure-store` resuelto en runtime. */
  secure?: SecureKVStore | null;
  /** Fuente aleatoria; por defecto `expo-crypto`/WebCrypto. */
  random?: RandomBytes | null;
  /**
   * Devuelve una muestra cifrada de SQLite/outbox antes de crear o restaurar
   * una clave. Es obligatorio cuando SecureStore no contiene la clave.
   */
  probeExistingEncryptedData?: () => Promise<EncryptedDataProbe | null>;
}

let state: FieldEncryptionState = { status: 'unknown' };
let inflight: Promise<FieldEncryptionState> | null = null;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** Hex de 64 caracteres -> 32 bytes. `null` si el contenido no es válido. */
export function keyFromHex(hex: string | null): Uint8Array | null {
  if (typeof hex !== 'string') return null;
  const trimmed = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(trimmed)) return null;
  const bytes = new Uint8Array(KEY_BYTES);
  for (let i = 0; i < KEY_BYTES; i += 1) {
    bytes[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function webcryptoRandom(): RandomBytes | null {
  const webcrypto = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } })
    .crypto;
  if (typeof webcrypto?.getRandomValues !== 'function') return null;
  return (length: number) => {
    const bytes = new Uint8Array(length);
    webcrypto.getRandomValues!(bytes);
    return bytes;
  };
}

/**
 * Resuelve una fuente aleatoria síncrona: `expo-crypto.getRandomBytes` primero
 * y WebCrypto después (web/Jest). `require` perezoso para no romper el bundle
 * cuando el módulo no existe. Si el módulo nativo revienta al llamarlo (Jest,
 * web), se cae a WebCrypto en vez de tumbar el arranque.
 */
export function resolveCryptoRandom(): RandomBytes | null {
  const web = webcryptoRandom();
  let native: ((n: number) => Uint8Array) | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('expo-crypto') as { getRandomBytes?: (n: number) => Uint8Array };
    if (typeof mod?.getRandomBytes === 'function') native = mod.getRandomBytes.bind(mod);
  } catch {
    native = null;
  }
  if (!native) return web;
  return (length: number) => {
    try {
      return new Uint8Array(native!(length));
    } catch {
      if (web) return web(length);
      throw new Error('expo-crypto no pudo generar bytes aleatorios');
    }
  };
}

export function fieldEncryptionState(): FieldEncryptionState {
  return { ...state };
}

export function fieldEncryptionEnabled(): boolean {
  return getFieldCipher() !== null;
}

function authenticatesProbe(key: Uint8Array, random: RandomBytes, probe: EncryptedDataProbe): boolean {
  if (!probe.table || !probe.column || !probe.envelope) return false;
  try {
    createFieldCipher(key, random).open(probe.envelope, aadFor(probe.table, probe.column));
    return true;
  } catch {
    return false;
  }
}

async function load(deps: InitFieldEncryptionDeps): Promise<FieldEncryptionState> {
  const secure = deps.secure === undefined ? resolveSecureStore() : deps.secure;
  if (!secure) {
    console.warn('[db] SecureStore no disponible: la base local queda SIN cifrar en reposo.');
    state = { status: 'unavailable', message: 'SecureStore no disponible' };
    return state;
  }

  const random = deps.random === undefined ? resolveCryptoRandom() : deps.random;
  if (!random) {
    state = { status: 'error', message: 'sin fuente aleatoria síncrona' };
    console.warn(`[db] ${state.message}`);
    return state;
  }

  const storageKey = secureKeyFor(FIELD_KEY_ID);
  let stored: string | null = null;
  try {
    stored = await secure.getItemAsync(storageKey);
  } catch (error) {
    state = { status: 'error', message: `no se pudo leer la llave: ${messageOf(error)}` };
    console.warn(`[db] ${state.message}`);
    return state;
  }

  let key = keyFromHex(stored);
  if (stored !== null && key === null) {
    // No se reemplaza una entrada corrupta durante el arranque. El usuario debe
    // presentar un código que autentique datos locales antes de restaurarla.
    state = {
      status: 'recovery_required',
      message: 'la clave guardada está corrupta; se requiere un código de recuperación verificado',
    };
    console.warn(`[db] ${state.message}`);
    return state;
  }

  if (!deps.probeExistingEncryptedData) {
    state = {
      status: 'error',
      message: 'no se verificó el almacenamiento local; no se habilitó ni creó una clave',
    };
    console.warn(`[db] ${state.message}`);
    return state;
  }

  let encryptedProbe: EncryptedDataProbe | null;
  try {
    encryptedProbe = await deps.probeExistingEncryptedData();
  } catch (error) {
    state = {
      status: 'error',
      message: `no se pudo inspeccionar el almacenamiento local; no se habilitó ni creó una clave: ${messageOf(error)}`,
    };
    console.warn(`[db] ${state.message}`);
    return state;
  }

  if (key !== null && encryptedProbe && !authenticatesProbe(key, random, encryptedProbe)) {
    state = {
      status: 'recovery_required',
      message: 'la clave de SecureStore no autentica los datos cifrados locales; se requiere el código de recuperación',
    };
    console.warn(`[db] ${state.message}`);
    return state;
  }

  if (key === null) {
    if (encryptedProbe) {
      state = {
        status: 'recovery_required',
        message: 'hay datos cifrados pero falta la clave original; no se generó ni guardó una clave nueva',
      };
      console.warn(`[db] ${state.message}`);
      return state;
    }

    try {
      key = random(KEY_BYTES);
      if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES) {
        throw new Error('tamaño de llave inválido');
      }
      await secure.setItemAsync(storageKey, toHex(key));
    } catch (error) {
      state = { status: 'error', message: `no se pudo crear la llave: ${messageOf(error)}` };
      console.warn(`[db] ${state.message}`);
      return state;
    }
  }

  let cipher: FieldCipher;
  try {
    cipher = createFieldCipher(key, random);
  } catch (error) {
    state = { status: 'error', message: `no se pudo construir el cifrador: ${messageOf(error)}` };
    console.warn(`[db] ${state.message}`);
    return state;
  }

  setFieldCipher(cipher);
  state = { status: 'enabled' };
  return state;
}

/**
 * Instala el cifrado de campos. Idempotente: las llamadas siguientes comparten
 * el mismo resultado (también el fallo), así que se puede invocar desde el
 * arranque y desde el motor de sync sin duplicar trabajo.
 */
export function initFieldEncryption(
  deps: InitFieldEncryptionDeps = {},
): Promise<FieldEncryptionState> {
  if (inflight === null) inflight = load(deps);
  return inflight;
}

/** Arranca (si hace falta) y espera a que el cifrado esté decidido. */
export function fieldEncryptionReady(): Promise<FieldEncryptionState> {
  return initFieldEncryption();
}

/**
 * Exporta un código de recuperación de alta entropía. El código contiene la
 * clave AES-256 local sin envolver: quien lo obtenga puede descifrar un backup
 * local de esta instalación. La UI debe advertirlo y nunca registrarlo.
 */
export async function exportFieldEncryptionRecoveryCode(
  deps: Pick<InitFieldEncryptionDeps, 'secure'> = {},
): Promise<string> {
  const secure = deps.secure === undefined ? resolveSecureStore() : deps.secure;
  if (!secure) throw new Error('SecureStore no está disponible en este dispositivo');
  const stored = await secure.getItemAsync(secureKeyFor(FIELD_KEY_ID));
  const storedKey = keyFromHex(stored);
  if (stored === null || storedKey === null) {
    throw new Error('No hay una clave local válida para exportar');
  }
  if (state.status !== 'enabled' || !fieldEncryptionEnabled()) {
    throw new Error('El cifrado local no está inicializado; no se puede exportar la clave');
  }
  return FIELD_RECOVERY_PREFIX + stored.toLowerCase();
}

/**
 * Restaura la clave solo si autentica al menos un sobre local existente.
 * Una clave incorrecta nunca se escribe en SecureStore ni reemplaza otra.
 */
export async function restoreFieldEncryptionRecoveryCode(
  recoveryCode: string,
  deps: InitFieldEncryptionDeps = {},
): Promise<FieldEncryptionState> {
  const match = recoveryCode.match(/^eventops-recovery-v1:([0-9a-f]{64})$/i);
  if (!match) throw new Error('Código de recuperación inválido o con formato desconocido');

  const secure = deps.secure === undefined ? resolveSecureStore() : deps.secure;
  if (!secure) throw new Error('SecureStore no está disponible en este dispositivo');
  const random = deps.random === undefined ? resolveCryptoRandom() : deps.random;
  if (!random) throw new Error('No hay una fuente aleatoria segura disponible');

  const key = keyFromHex(match[1]);
  if (!key) throw new Error('Código de recuperación inválido');

  const storageKey = secureKeyFor(FIELD_KEY_ID);
  const stored = await secure.getItemAsync(storageKey);

  if (!deps.probeExistingEncryptedData) {
    throw new Error('No se configuró la inspección del almacenamiento cifrado');
  }
  const probe = await deps.probeExistingEncryptedData();
  if (!probe || !probe.table || !probe.column || !probe.envelope) {
    throw new Error('No se encontró un dato cifrado válido para verificar el código');
  }

  // Primero se autentica el código importado contra el ciphertext existente.
  // Nunca se modifica SecureStore si este paso falla.
  const cipher = createFieldCipher(key, random);
  cipher.open(probe.envelope, aadFor(probe.table, probe.column));

  let replaceStoredKey = stored === null;
  if (stored !== null) {
    const existing = keyFromHex(stored);
    if (!existing) {
      // Una entrada inválida solo se repara después de autenticar GCM.
      replaceStoredKey = true;
    } else if (toHex(existing) !== toHex(key)) {
      // Aceptamos una clave válida de otro dispositivo solo cuando NO abre los
      // datos locales actuales y el código importado SÍ los autenticó arriba.
      if (authenticatesProbe(existing, random, probe)) {
        throw new Error('La clave local actual ya autentica los datos; se rechazó reemplazarla');
      }
      replaceStoredKey = true;
    }
  }

  if (replaceStoredKey) {
    await secure.setItemAsync(storageKey, toHex(key));
  }

  setFieldCipher(cipher);
  state = { status: 'enabled' };
  inflight = Promise.resolve(state);
  return { ...state };
}

/** Solo para tests: olvida el estado memoizado y desinstala el cifrador. */
export function resetFieldEncryptionForTests(): void {
  inflight = null;
  state = { status: 'unknown' };
  setFieldCipher(null);
}
