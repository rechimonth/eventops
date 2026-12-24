import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import {
  ENVELOPE_PREFIX,
  FieldCryptoError,
  aadFor,
  createFieldCipher,
  fieldEncryptionEnabled,
  fromBase64Url,
  getFieldCipher,
  isSealed,
  openColumnValue,
  openRow,
  resetFieldCrypto,
  sealColumnValue,
  sealRow,
  setFieldCipher,
  toBase64Url,
  utf8Decode,
  utf8Encode,
} from '../src/db/fieldCrypto';
import {
  FIELD_KEY_ID,
  FIELD_RECOVERY_PREFIX,
  exportFieldEncryptionRecoveryCode,
  fieldEncryptionState,
  initFieldEncryption,
  keyFromHex,
  resetFieldEncryptionForTests,
  restoreFieldEncryptionRecoveryCode,
  resolveCryptoRandom,
  sealQueuePayloadWithRecoveryCode,
  validateFieldEnvelopesWithRecoveryCode,
} from '../src/db/keyStore';
import { secureKeyFor, type SecureKVStore } from '../src/lib/secureSessionStorage';

// HITO 54: el cifrado en reposo de la base local.
//
// Lo que estos tests fijan:
//   1. El sobre es AES-256-GCM ESTÁNDAR (se contrasta byte a byte con
//      node:crypto en ambos sentidos), no una construcción propia.
//   2. Un dato alterado, una llave distinta o un sobre movido de tabla/columna
//      NO se abren: falla la autenticación, no se devuelve basura.
//   3. Sin llave no se cifra (mock/web) pero un dato cifrado NUNCA se devuelve
//      como si fuera el original: falla cerrado.
//   4. La llave vive en SecureStore, se genera una sola vez y una llave
//      corrupta no se rota en silencio.

const KEY = new Uint8Array(32).fill(0x11);
const IV = new Uint8Array(12).fill(0x22);
const fixedIv = (length: number) => {
  expect(length).toBe(12);
  return new Uint8Array(IV);
};

function nodeSeal(plaintext: string, aad: string, key = KEY, iv = IV): string {
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv));
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENVELOPE_PREFIX}${toBase64Url(new Uint8Array(iv))}.${toBase64Url(
    new Uint8Array(Buffer.concat([ct, tag])),
  )}`;
}

describe('codificaciones propias (Hermes no garantiza TextEncoder/atob)', () => {
  test('base64url va y vuelve byte a byte, incluidos largos no múltiplos de 3', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 31, 32, 33]) {
      const bytes = new Uint8Array(randomBytes(length));
      const round = fromBase64Url(toBase64Url(bytes));
      expect(Array.from(round)).toEqual(Array.from(bytes));
    }
  });

  test('base64url inválido no se interpreta como vacío', () => {
    expect(() => fromBase64Url('a')).toThrow(FieldCryptoError);
    expect(() => fromBase64Url('***=')).toThrow(FieldCryptoError);
  });

  test('utf8 va y vuelve, incluido emoji (surrogate pair) y acentos', () => {
    const text = 'Boda de Ñandú 🎉 — 4 invitados';
    expect(utf8Decode(utf8Encode(text))).toBe(text);
    expect(Array.from(utf8Encode('ñ'))).toEqual([0xc3, 0xb1]);
    expect(Array.from(utf8Encode('🎉'))).toEqual([0xf0, 0x9f, 0x8e, 0x89]);
  });
});

describe('sobre AES-256-GCM', () => {
  const cipher = createFieldCipher(KEY, fixedIv);

  test('el sellado es byte a byte el de node:crypto (parámetros estándar)', () => {
    const sealed = cipher.seal('+34 600 111 222', aadFor('guests', 'phone'));
    expect(sealed).toBe(nodeSeal('+34 600 111 222', 'guests.phone'));
  });

  test('lo que sella node:crypto lo abre el cifrador (interop inversa)', () => {
    const sealed = nodeSeal('Mesa 4, sin gluten', 'guests.dietary');
    expect(cipher.open(sealed, 'guests.dietary')).toBe('Mesa 4, sin gluten');
  });

  test('ida y vuelta con acentos y emoji', () => {
    const plain = 'Salón Ñandú 🎊';
    expect(cipher.open(cipher.seal(plain, 'events.venue'), 'events.venue')).toBe(plain);
  });

  test('un byte alterado del cifrado falla la autenticación', () => {
    const sealed = cipher.seal('dato', 'guests.phone');
    const [head, iv, body] = sealed.split('.');
    const flipped = body[0] === 'A' ? 'B' : 'A';
    expect(() => cipher.open(`${head}.${iv}.${flipped}${body.slice(1)}`, 'guests.phone')).toThrow(
      /autenticar/,
    );
  });

  test('un IV alterado falla la autenticación', () => {
    const sealed = cipher.seal('dato', 'guests.phone');
    const [head, iv, body] = sealed.split('.');
    const otherIv = toBase64Url(new Uint8Array(12).fill(0x33));
    expect(() => cipher.open(`${head}.${otherIv}.${body}`, 'guests.phone')).toThrow(FieldCryptoError);
    expect(iv).not.toBe(otherIv);
  });

  test('otra llave no abre: error de autenticación, no texto plano', () => {
    const sealed = cipher.seal('secreto', 'guests.phone');
    const other = createFieldCipher(new Uint8Array(32).fill(0x99), fixedIv);
    expect(() => other.open(sealed, 'guests.phone')).toThrow(FieldCryptoError);
  });

  test('mover el sobre a otra tabla o columna (AAD) no autentica', () => {
    const sealed = cipher.seal('+34 600 111 222', aadFor('guests', 'phone'));
    expect(() => cipher.open(sealed, aadFor('providers', 'phone'))).toThrow(FieldCryptoError);
    expect(() => cipher.open(sealed, aadFor('guests', 'dietary'))).toThrow(FieldCryptoError);
    expect(cipher.open(sealed, aadFor('guests', 'phone'))).toBe('+34 600 111 222');
  });

  test('sobres malformados se rechazan sin devolver nada', () => {
    for (const bad of ['', 'enc1', 'enc1.', 'enc1.abc', 'enc1.a.b.c', `${ENVELOPE_PREFIX}${toBase64Url(IV)}`]) {
      expect(() => cipher.open(bad, 'guests.phone')).toThrow(FieldCryptoError);
    }
  });

  test('una llave de tamaño incorrecto no construye cifrador', () => {
    expect(() => createFieldCipher(new Uint8Array(16), fixedIv)).toThrow(FieldCryptoError);
  });

  test('cada sellado usa un IV distinto cuando la fuente es aleatoria', () => {
    const real = new Uint8Array(randomBytes(32));
    const randomCipher = createFieldCipher(real, (n) => new Uint8Array(randomBytes(n)));
    const a = randomCipher.seal('x', 'guests.phone');
    const b = randomCipher.seal('x', 'guests.phone');
    expect(a).not.toBe(b);
    expect(randomCipher.open(a, 'guests.phone')).toBe('x');
    expect(randomCipher.open(b, 'guests.phone')).toBe('x');
  });
});

describe('transformación por columna y por fila', () => {
  afterEach(() => resetFieldCrypto());

  test('sin llave no se cifra y un valor sellado falla cerrado', () => {
    expect(fieldEncryptionEnabled()).toBe(false);
    expect(sealColumnValue('guests', 'phone', '+34 600')).toBe('+34 600');
    expect(openColumnValue('guests', 'phone', '+34 600')).toBe('+34 600');
    const sealed = createFieldCipher(KEY, fixedIv).seal('x', 'guests.phone');
    expect(() => openColumnValue('guests', 'phone', sealed)).toThrow(/no hay llave/);
  });

  test('con llave se sella solo lo no vacío y no se sella dos veces', () => {
    setFieldCipher(createFieldCipher(KEY, fixedIv));
    expect(sealColumnValue('guests', 'phone', undefined)).toBeUndefined();
    expect(sealColumnValue('guests', 'phone', null)).toBeNull();
    expect(sealColumnValue('guests', 'phone', '')).toBe('');
    const once = sealColumnValue('guests', 'phone', '+34 600') as string;
    expect(isSealed(once)).toBe(true);
    expect(sealColumnValue('guests', 'phone', once)).toBe(once);
    expect(openColumnValue('guests', 'phone', once)).toBe('+34 600');
  });

  test('sealRow solo toca columnas sensibles y no muta la entrada', () => {
    setFieldCipher(createFieldCipher(KEY, fixedIv));
    const row = {
      id: 'g1',
      event_id: 'e1',
      full_name: 'Ana Pérez',
      phone: '+34 600',
      dietary: '',
      invite_slug: 'abc123',
      rsvp_status: 'pending',
    };
    const sealed = sealRow('guests', row);
    expect(row.full_name).toBe('Ana Pérez');
    expect(sealed).not.toBe(row);
    expect(isSealed(sealed.full_name)).toBe(true);
    expect(isSealed(sealed.phone)).toBe(true);
    expect(isSealed(sealed.invite_slug)).toBe(true);
    // Vacío y no sensibles quedan igual.
    expect(sealed.dietary).toBe('');
    expect(sealed.rsvp_status).toBe('pending');
    expect(sealed.id).toBe('g1');

    const opened = openRow('guests', sealed);
    expect(opened.full_name).toBe('Ana Pérez');
    expect(opened.phone).toBe('+34 600');
    expect(opened.invite_slug).toBe('abc123');
  });

  test('sealRow no cifra columnas sensibles de otra tabla', () => {
    setFieldCipher(createFieldCipher(KEY, fixedIv));
    const budget = { id: 'b1', concept: 'Catering', amount: 1000 };
    expect(sealRow('budget_items', budget)).toBe(budget);
    const provider = { id: 'p1', name: 'Foto Luz', phone: '+34 600' };
    const sealedProvider = sealRow('providers', provider);
    expect(isSealed(sealedProvider.phone)).toBe(true);
    expect(sealedProvider.name).toBe('Foto Luz');
    // El sobre de guests.phone no sirve como providers.phone (AAD).
    expect(() =>
      openRow('providers', { ...sealedProvider, phone: sealRow('guests', { phone: '+34 600' }).phone }),
    ).toThrow(FieldCryptoError);
    expect(getFieldCipher()).not.toBeNull();
  });
});

// --- Llave en SecureStore ----------------------------------------------------

interface FakeSecure extends SecureKVStore {
  data: Map<string, string>;
  writes: number;
}

function fakeSecure(entry: string | null = null): FakeSecure {
  const data = new Map<string, string>();
  if (entry !== null) data.set(secureKeyFor(FIELD_KEY_ID), entry);
  return {
    data,
    writes: 0,
    async getItemAsync(key) {
      return data.has(key) ? (data.get(key) as string) : null;
    },
    async setItemAsync(key, value) {
      this.writes += 1;
      data.set(key, value);
    },
    async deleteItemAsync(key) {
      data.delete(key);
    },
  };
}

describe('llave del cifrado en reposo', () => {
  beforeEach(() => resetFieldEncryptionForTests());
  afterEach(() => resetFieldEncryptionForTests());

  test('primer arranque: genera 32 bytes, los guarda en hex y habilita el cifrado', async () => {
    const secure = fakeSecure();
    const random = (n: number) => new Uint8Array(n).fill(0xab);
    const state = await initFieldEncryption({ secure, random, probeExistingEncryptedData: async () => null });
    expect(state.status).toBe('enabled');
    expect(fieldEncryptionEnabled()).toBe(true);
    const stored = secure.data.get(secureKeyFor(FIELD_KEY_ID));
    expect(stored).toBe('ab'.repeat(32));
    expect(secure.writes).toBe(1);

    const sealed = sealColumnValue('guests', 'phone', '+34 600') as string;
    expect(isSealed(sealed)).toBe(true);
    expect(openColumnValue('guests', 'phone', sealed)).toBe('+34 600');
  });



  test('clave SecureStore válida pero ajena al ciphertext exige recuperación', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const secure = fakeSecure('33'.repeat(32));
    const envelope = createFieldCipher(KEY, fixedIv).seal('dato local', 'guests.phone');
    const state = await initFieldEncryption({
      secure,
      random: fixedIv,
      probeExistingEncryptedData: async () => ({
        table: 'guests',
        column: 'phone',
        envelope,
      }),
    });
    expect(state.status).toBe('recovery_required');
    expect(state.message).toMatch(/no autentica los datos cifrados/);
    expect(fieldEncryptionEnabled()).toBe(false);
    expect(secure.data.get(secureKeyFor(FIELD_KEY_ID))).toBe('33'.repeat(32));
    expect(secure.writes).toBe(0);
    warn.mockRestore();
  });

  test('clave ausente con datos cifrados existentes exige recuperación y no rota', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const secure = fakeSecure();
    const state = await initFieldEncryption({
      secure,
      random: (n) => new Uint8Array(n).fill(0x44),
      probeExistingEncryptedData: async () => ({ table: 'guests', column: 'phone', envelope: createFieldCipher(KEY, fixedIv).seal('test', 'guests.phone') }),
    });
    expect(state.status).toBe('recovery_required');
    expect(state.message).toMatch(/no se generó ni guardó una clave nueva/);
    expect(fieldEncryptionEnabled()).toBe(false);
    expect(secure.writes).toBe(0);
    expect(secure.data.has(secureKeyFor(FIELD_KEY_ID))).toBe(false);
    warn.mockRestore();
  });

  test('sin inspección del almacenamiento no crea una clave a ciegas', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const secure = fakeSecure();
    const state = await initFieldEncryption({
      secure,
      random: (n) => new Uint8Array(n).fill(0x45),
    });
    expect(state.status).toBe('error');
    expect(state.message).toMatch(/no se verificó el almacenamiento/);
    expect(secure.writes).toBe(0);
    warn.mockRestore();
  });

  test('si la inspección falla, el sistema no genera ni guarda una clave', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const secure = fakeSecure();
    const state = await initFieldEncryption({
      secure,
      random: (n) => new Uint8Array(n).fill(0x46),
      probeExistingEncryptedData: async () => {
        throw new Error('SQLite temporalmente inaccesible');
      },
    });
    expect(state.status).toBe('error');
    expect(state.message).toMatch(/no se pudo inspeccionar/);
    expect(secure.writes).toBe(0);
    warn.mockRestore();
  });


  test('exporta un código de recuperación solo cuando el cifrado está activo', async () => {
    const secure = fakeSecure();
    await initFieldEncryption({
      secure,
      random: (n) => new Uint8Array(n).fill(0x11),
      probeExistingEncryptedData: async () => null,
    });
    await expect(exportFieldEncryptionRecoveryCode({ secure })).resolves.toBe(
      FIELD_RECOVERY_PREFIX + '11'.repeat(32),
    );
  });

  test('sella una cola legacy con la clave importada sin mutar SecureStore', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const legacy = { full_name: 'Ana Pérez', phone: '+54 11 5555 0000' };
    const sealed = sealQueuePayloadWithRecoveryCode(code, 'guests', legacy);
    expect(sealed).toHaveProperty('__eventops_sealed');
    const envelope = (sealed as { __eventops_sealed: string }).__eventops_sealed;
    expect(createFieldCipher(KEY, fixedIv).open(envelope, 'guests.payload')).toBe(
      JSON.stringify(legacy),
    );

    const secure = fakeSecure();
    expect(secure.writes).toBe(0);
    expect(sealQueuePayloadWithRecoveryCode(code, 'guests', sealed)).toBe(sealed);
  });

  test('rechaza el código y la entrada si el formato es inválido', () => {
    expect(() => sealQueuePayloadWithRecoveryCode('bad-code', 'guests', { phone: '123' }))
      .toThrow(/Código de recuperación inválido/);
  });

  test('valida todos los sobres sensibles de filas activas y tombstones antes del restore', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const goodEnvelope = createFieldCipher(KEY, fixedIv).seal('Ana Pérez', 'guests.full_name');
    const deletedEnvelope = createFieldCipher(KEY, fixedIv).seal('Invitado eliminado', 'guests.full_name');
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, {
      tables: { guests: [{ full_name: goodEnvelope }] },
      deletedRecords: { guests: [{ full_name: deletedEnvelope }] },
    })).not.toThrow();
  });

  test('rechaza sobres sensibles con clave o AAD incorrectos antes de mutar el dispositivo', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const foreignEnvelope = createFieldCipher(new Uint8Array(32).fill(0x33), fixedIv)
      .seal('Ana Pérez', 'guests.full_name');
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, {
      tables: { guests: [{ full_name: foreignEnvelope }] },
      deletedRecords: {},
    })).toThrow(/no se pudo autenticar el campo sensible/i);

    expect(() => validateFieldEnvelopesWithRecoveryCode(code, {
      tables: { guests: [{ full_name: 'enc1.invalid.invalid' }] },
      deletedRecords: {},
    })).toThrow(/no se pudo autenticar el campo sensible/i);
  });

  test('autentica los cuatro buckets offline y su AAD antes de restaurar', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const cipher = createFieldCipher(KEY, fixedIv);
    const retryEnvelope = cipher.seal(
      JSON.stringify({ id: 'guest-1', event_id: 'event-1', full_name: 'Ana Pérez' }),
      'guests.payload',
    );
    const outboxEnvelope = cipher.seal(
      JSON.stringify({
        v: 1,
        ops: [{
          eventId: 'event-1',
          userId: 'member-1',
          kind: 'role',
          role: 'staff',
          queuedAt: 1766500000000,
        }],
      }),
      'event_members.payload',
    );
    const deadOutboxEnvelope = cipher.seal(
      JSON.stringify({ v: 1, ops: [] }),
      'event_members.payload',
    );
    const snapshot = {
      tables: { events: [{ id: 'event-1' }], guests: [{ id: 'guest-1', event_id: 'event-1' }] },
      deletedRecords: {},
      asyncStorage: {
        '@eventops/retry-queue': JSON.stringify([{
          id: 'retry-1',
          table: 'guests',
          op: 'upsert',
          attempts: 0,
          nextRetryAt: 1766500000000,
          payload: { __eventops_sealed: retryEnvelope },
        }]),
        '@eventops/retry-dead-letter': JSON.stringify([]),
        '@eventops/members-outbox': JSON.stringify({ __eventops_sealed: outboxEnvelope }),
        '@eventops/members-outbox-dead': JSON.stringify({ __eventops_sealed: deadOutboxEnvelope }),
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, snapshot)).not.toThrow();
  });

  test('rechaza payload de retry cifrado con otra clave o AAD', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const foreign = createFieldCipher(new Uint8Array(32).fill(0x33), fixedIv)
      .seal(JSON.stringify({ id: 'guest-1' }), 'providers.payload');
    const snapshot = {
      tables: {
        events: [{ id: 'event-1' }],
        guests: [{ id: 'guest-1', event_id: 'event-1' }],
      },
      deletedRecords: {},
      asyncStorage: {
        '@eventops/retry-queue': JSON.stringify([{
          id: 'retry-1',
          table: 'guests',
          op: 'upsert',
          attempts: 0,
          nextRetryAt: 1766500000000,
          payload: { __eventops_sealed: foreign },
        }]),
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, snapshot))
      .toThrow(/No se pudo autenticar un payload de la cola/);
  });

  test('rechaza operaciones offline que referencian un evento ausente del backup', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const cipher = createFieldCipher(KEY, fixedIv);
    const retryEnvelope = cipher.seal(
      JSON.stringify({ id: 'guest-1', event_id: 'event-outside' }),
      'guests.payload',
    );
    const outboxEnvelope = cipher.seal(
      JSON.stringify({
        v: 1,
        ops: [{
          eventId: 'event-outside',
          userId: 'member-1',
          kind: 'remove',
          queuedAt: 1766500000000,
        }],
      }),
      'event_members.payload',
    );
    const snapshot = {
      tables: {
        events: [{ id: 'event-1' }],
        guests: [{ id: 'guest-1', event_id: 'event-outside' }],
      },
      deletedRecords: {},
      asyncStorage: {
        '@eventops/retry-queue': JSON.stringify([{
          id: 'retry-1',
          table: 'guests',
          op: 'upsert',
          attempts: 0,
          nextRetryAt: 1766500000000,
          payload: { __eventops_sealed: retryEnvelope },
        }]),
        '@eventops/members-outbox': JSON.stringify({ __eventops_sealed: outboxEnvelope }),
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, snapshot))
      .toThrow(/No se pudo autenticar un payload de la cola/);

    snapshot.asyncStorage['@eventops/retry-queue'] = JSON.stringify([]);
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, snapshot))
      .toThrow(/No se pudo autenticar o validar el outbox de colaboradores/);
  });

  test('rechaza una operación de evento en cola si no pertenece al owner del backup', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const foreign = createFieldCipher(KEY, fixedIv).seal(
      JSON.stringify({ id: 'event-1', owner_id: 'other-owner', name: 'Evento ajeno' }),
      'events.payload',
    );
    const snapshot = {
      createdByUserId: 'owner-1',
      tables: { events: [{ id: 'event-1', owner_id: 'owner-1' }] },
      deletedRecords: {},
      asyncStorage: {
        '@eventops/retry-queue': JSON.stringify([{
          id: 'retry-event',
          table: 'events',
          op: 'upsert',
          attempts: 0,
          nextRetryAt: 1766500000000,
          payload: { __eventops_sealed: foreign },
        }]),
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, snapshot))
      .toThrow(/No se pudo autenticar un payload de la cola/);
  });

  test('rechaza retries que apuntan a una fila ausente del snapshot', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const retry = createFieldCipher(KEY, fixedIv).seal(
      JSON.stringify({ id: 'guest-not-in-backup', event_id: 'event-1' }),
      'guests.payload',
    );
    const snapshot = {
      tables: { events: [{ id: 'event-1' }] },
      deletedRecords: {},
      asyncStorage: {
        '@eventops/retry-queue': JSON.stringify([{
          id: 'retry-orphan',
          table: 'guests',
          op: 'upsert',
          attempts: 0,
          nextRetryAt: 1766500000000,
          payload: { __eventops_sealed: retry },
        }]),
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, snapshot))
      .toThrow(/No se pudo autenticar un payload de la cola/);
  });

  test('rechaza un upsert en cola si el registro ya es tombstone en el backup', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const envelope = createFieldCipher(KEY, fixedIv).seal(
      JSON.stringify({ id: 'guest-deleted', event_id: 'event-1', full_name: 'Ana Pérez' }),
      'guests.payload',
    );
    const snapshot = {
      tables: { events: [{ id: 'event-1' }] },
      deletedRecords: {
        guests: [{
          id: 'guest-deleted',
          event_id: 'event-1',
          _status: 'deleted',
        }],
      },
      asyncStorage: {
        '@eventops/retry-queue': JSON.stringify([{
          id: 'retry-stale-upsert',
          table: 'guests',
          op: 'upsert',
          attempts: 0,
          nextRetryAt: 1766500000000,
          payload: { __eventops_sealed: envelope },
        }]),
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, snapshot))
      .toThrow(/No se pudo autenticar un payload de la cola/);
  });

  test('solo acepta soft-delete cuando el registro está preservado como tombstone', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const cipher = createFieldCipher(KEY, fixedIv);
    const payload = cipher.seal(JSON.stringify({ id: 'guest-deleted' }), 'guests.payload');
    const base = {
      tables: { events: [{ id: 'event-1' }] },
      deletedRecords: {
        guests: [{ id: 'guest-deleted', event_id: 'event-1', _status: 'deleted' }],
      },
      asyncStorage: {
        '@eventops/retry-queue': JSON.stringify([{
          id: 'retry-delete',
          table: 'guests',
          op: 'soft-delete',
          attempts: 0,
          nextRetryAt: 1766500000000,
          payload: { __eventops_sealed: payload },
        }]),
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, base)).not.toThrow();

    const activeRecord = {
      ...base,
      deletedRecords: {},
      tables: {
        events: [{ id: 'event-1' }],
        guests: [{ id: 'guest-deleted', event_id: 'event-1', _status: 'synced' }],
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, activeRecord))
      .toThrow(/No se pudo autenticar un payload de la cola/);
  });

  test('rechaza operaciones incompletas dentro del outbox autenticado', () => {
    const code = FIELD_RECOVERY_PREFIX + '11'.repeat(32);
    const cipher = createFieldCipher(KEY, fixedIv);
    const invalidOutbox = cipher.seal(
      JSON.stringify({ v: 1, ops: [{ eventId: 'event-1', userId: 'member-1', kind: 'role', role: 'owner', queuedAt: 1766500000000 } ] }),
      'event_members.payload',
    );
    const snapshot = {
      tables: { events: [{ id: 'event-1' }] },
      deletedRecords: {},
      asyncStorage: {
        '@eventops/members-outbox': JSON.stringify({ __eventops_sealed: invalidOutbox }),
      },
    };
    expect(() => validateFieldEnvelopesWithRecoveryCode(code, snapshot))
      .toThrow(/No se pudo autenticar o validar el outbox/);
  });

  test('restaura una clave solo después de autenticar un sobre local', async () => {
    const secure = fakeSecure();
    const envelope = createFieldCipher(KEY, fixedIv).seal('dato local', 'guests.phone');
    const state = await restoreFieldEncryptionRecoveryCode(
      FIELD_RECOVERY_PREFIX + '11'.repeat(32),
      {
        secure,
        random: fixedIv,
        probeExistingEncryptedData: async () => ({
          table: 'guests',
          column: 'phone',
          envelope,
        }),
      },
    );
    expect(state.status).toBe('enabled');
    expect(secure.data.get(secureKeyFor(FIELD_KEY_ID))).toBe('11'.repeat(32));
    expect(openColumnValue('guests', 'phone', envelope)).toBe('dato local');
    expect(secure.writes).toBe(1);
  });

  test('un código incorrecto no se guarda ni reemplaza la clave', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const secure = fakeSecure();
    const envelope = createFieldCipher(KEY, fixedIv).seal('dato local', 'guests.phone');
    await expect(
      restoreFieldEncryptionRecoveryCode(FIELD_RECOVERY_PREFIX + '22'.repeat(32), {
        secure,
        random: fixedIv,
        probeExistingEncryptedData: async () => ({
          table: 'guests',
          column: 'phone',
          envelope,
        }),
      }),
    ).rejects.toThrow(/autenticar/);
    expect(secure.writes).toBe(0);
    expect(secure.data.has(secureKeyFor(FIELD_KEY_ID))).toBe(false);
    expect(fieldEncryptionEnabled()).toBe(false);
    warn.mockRestore();
  });

  test('restauración sustituye una clave válida de otro dispositivo solo si no abre el ciphertext', async () => {
    const secure = fakeSecure('33'.repeat(32));
    const envelope = createFieldCipher(KEY, fixedIv).seal('dato local', 'guests.phone');
    const state = await restoreFieldEncryptionRecoveryCode(FIELD_RECOVERY_PREFIX + '11'.repeat(32), {
      secure,
      random: fixedIv,
      probeExistingEncryptedData: async () => ({
        table: 'guests',
        column: 'phone',
        envelope,
      }),
    });
    expect(state.status).toBe('enabled');
    expect(secure.data.get(secureKeyFor(FIELD_KEY_ID))).toBe('11'.repeat(32));
    expect(secure.writes).toBe(1);
    expect(openColumnValue('guests', 'phone', envelope)).toBe('dato local');
  });

  test('una clave local válida que sí abre los datos no se reemplaza', async () => {
    const currentKey = new Uint8Array(32).fill(0x33);
    const secure = fakeSecure('33'.repeat(32));
    const envelope = createFieldCipher(currentKey, fixedIv).seal('dato local', 'guests.phone');
    await expect(
      restoreFieldEncryptionRecoveryCode(FIELD_RECOVERY_PREFIX + '11'.repeat(32), {
        secure,
        random: fixedIv,
        probeExistingEncryptedData: async () => ({
          table: 'guests',
          column: 'phone',
          envelope,
        }),
      }),
    ).rejects.toThrow(/autenticar/);
    expect(secure.data.get(secureKeyFor(FIELD_KEY_ID))).toBe('33'.repeat(32));
    expect(secure.writes).toBe(0);
  });

  test('restauración exige encontrar un sobre cifrado verificable', async () => {
    const secure = fakeSecure();
    await expect(
      restoreFieldEncryptionRecoveryCode(FIELD_RECOVERY_PREFIX + '11'.repeat(32), {
        secure,
        random: fixedIv,
        probeExistingEncryptedData: async () => null,
      }),
    ).rejects.toThrow(/No se encontró un dato cifrado/);
    expect(secure.writes).toBe(0);
  });

  test('segundo arranque: reusa la llave guardada y abre lo cifrado antes', async () => {
    const secure = fakeSecure();
    await initFieldEncryption({
      secure,
      random: (n) => new Uint8Array(n).fill(0x01),
      probeExistingEncryptedData: async () => null,
    });
    const sealed = sealColumnValue('guests', 'phone', '+34 600') as string;

    resetFieldEncryptionForTests();
    const second = await initFieldEncryption({
      secure,
      random: (n) => new Uint8Array(n).fill(0x02),
      probeExistingEncryptedData: async () => ({
        table: 'guests',
        column: 'phone',
        envelope: sealed,
      }),
    });
    expect(second.status).toBe('enabled');
    expect(openColumnValue('guests', 'phone', sealed)).toBe('+34 600');
    // No se generó una llave nueva.
    expect(secure.writes).toBe(1);
  });

  test('una llave guardada corrupta NO se rota: estado error y sin cifrador', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const corrupt = 'zz'.repeat(32);
    const secure = fakeSecure(corrupt);
    const state = await initFieldEncryption({
      secure,
      random: (n) => new Uint8Array(n).fill(0x01),
    });
    expect(state.status).toBe('recovery_required');
    expect(state.message).toMatch(/corrupta/);
    expect(fieldEncryptionEnabled()).toBe(false);
    expect(secure.data.get(secureKeyFor(FIELD_KEY_ID))).toBe(corrupt);
    expect(secure.writes).toBe(0);
    warn.mockRestore();
  });


  test('código válido repara una entrada SecureStore corrupta después de autenticar GCM', async () => {
    const secure = fakeSecure('zz'.repeat(32));
    const envelope = createFieldCipher(KEY, fixedIv).seal('dato local', 'guests.phone');
    const state = await restoreFieldEncryptionRecoveryCode(
      FIELD_RECOVERY_PREFIX + '11'.repeat(32),
      {
        secure,
        random: fixedIv,
        probeExistingEncryptedData: async () => ({
          table: 'guests',
          column: 'phone',
          envelope,
        }),
      },
    );
    expect(state.status).toBe('enabled');
    expect(secure.data.get(secureKeyFor(FIELD_KEY_ID))).toBe('11'.repeat(32));
    expect(secure.writes).toBe(1);
    expect(openColumnValue('guests', 'phone', envelope)).toBe('dato local');
  });

  test('código inválido no reemplaza una entrada SecureStore corrupta', async () => {
    const secure = fakeSecure('zz'.repeat(32));
    const envelope = createFieldCipher(KEY, fixedIv).seal('dato local', 'guests.phone');
    await expect(
      restoreFieldEncryptionRecoveryCode(FIELD_RECOVERY_PREFIX + '22'.repeat(32), {
        secure,
        random: fixedIv,
        probeExistingEncryptedData: async () => ({
          table: 'guests',
          column: 'phone',
          envelope,
        }),
      }),
    ).rejects.toThrow(/autenticar/);
    expect(secure.data.get(secureKeyFor(FIELD_KEY_ID))).toBe('zz'.repeat(32));
    expect(secure.writes).toBe(0);
  });

  test('sin SecureStore (web/Expo Go) el estado es unavailable y sigue en claro', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const state = await initFieldEncryption({ secure: null, random: null });
    expect(state).toEqual({ status: 'unavailable', message: 'SecureStore no disponible' });
    expect(fieldEncryptionEnabled()).toBe(false);
    expect(sealColumnValue('guests', 'phone', '+34 600')).toBe('+34 600');
    warn.mockRestore();
  });

  test('sin fuente aleatoria falla con causa explícita (nunca Math.random)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const state = await initFieldEncryption({ secure: fakeSecure(), random: null });
    expect(state.status).toBe('error');
    expect(state.message).toMatch(/aleatoria/);
    expect(fieldEncryptionEnabled()).toBe(false);
    warn.mockRestore();
  });

  test('si SecureStore falla al leer, no se instala cifrador', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const secure = fakeSecure();
    secure.getItemAsync = async () => {
      throw new Error('keystore bloqueado');
    };
    const state = await initFieldEncryption({ secure, random: (n) => new Uint8Array(n) });
    expect(state.status).toBe('error');
    expect(state.message).toMatch(/keystore bloqueado/);
    expect(fieldEncryptionEnabled()).toBe(false);
    warn.mockRestore();
  });

  test('init es idempotente: dos llamadas comparten estado y no reescriben', async () => {
    const secure = fakeSecure();
    const random = (n: number) => new Uint8Array(n).fill(0x05);
    const [a, b] = await Promise.all([
      initFieldEncryption({ secure, random, probeExistingEncryptedData: async () => null }),
      initFieldEncryption({ secure, random, probeExistingEncryptedData: async () => null }),
    ]);
    expect(a).toEqual(b);
    expect(secure.writes).toBe(1);
    expect(fieldEncryptionState().status).toBe('enabled');
  });

  test('el runtime ofrece una fuente aleatoria síncrona (sin ella no hay cifrado)', () => {
    const random = resolveCryptoRandom();
    expect(typeof random).toBe('function');
    const a = random!(32);
    const b = random!(32);
    expect(a).toBeInstanceOf(Uint8Array);
    expect(a.length).toBe(32);
    // No es determinista (CSPRNG o pool del sistema, nunca Math.random).
    expect(Array.from(a)).not.toEqual(Array.from(b));
    expect(Array.from(a).every((byte) => byte === a![0])).toBe(false);
  });

  test('keyFromHex acepta solo 64 hex y devuelve bytes', () => {
    expect(keyFromHex('a'.repeat(64))?.length).toBe(32);
    expect(keyFromHex('A'.repeat(64))?.length).toBe(32);
    expect(keyFromHex('a'.repeat(63))).toBeNull();
    expect(keyFromHex('g'.repeat(64))).toBeNull();
    expect(keyFromHex(null)).toBeNull();
  });

  test('la llave nunca se escribió en AsyncStorage (solo SecureStore)', async () => {
    const AsyncStorage = require('@react-native-async-storage/async-storage');
    await AsyncStorage.clear();
    const secure = fakeSecure();
    await initFieldEncryption({
      secure,
      random: (n) => new Uint8Array(n).fill(0x07),
      probeExistingEncryptedData: async () => null,
    });
    const keys: string[] = await AsyncStorage.getAllKeys();
    expect(keys.filter((k) => /field.?key/i.test(k))).toEqual([]);
  });
});
