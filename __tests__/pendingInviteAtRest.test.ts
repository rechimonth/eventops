import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  aadFor,
  createFieldCipher,
  isSealed,
  resetFieldCrypto,
  setFieldCipher,
} from '../src/db/fieldCrypto';
import {
  PENDING_INVITE_KEY,
  PENDING_INVITE_TTL_MS,
  openPendingInvite,
  readPendingInvite,
  readPendingInviteState,
  rememberPendingInvite,
  serializePendingInvite,
  serializeSealedPendingInvite,
} from '../src/lib/pendingInvite';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 56: el token de invitación pendiente es una capacidad (con una cuenta
// cualquiera, quien lo tenga entra al evento) y se guardaba en texto plano en
// AsyncStorage, que entra en los respaldos del dispositivo. Estos tests
// verifican el borde REAL de AsyncStorage:
//   1. Con llave, el token no aparece en claro en el disco y se lee de vuelta.
//   2. Un documento heredado en claro se sigue leyendo y se re-sella al escribir.
//   3. Sin llave el sellado es identidad (mocks/web/Expo Go), no un fallo.
//   4. Con otra llave se falla cerrado: `locked`, token null y el documento se
//      CONSERVA para cuando la llave vuelva.
//   5. El sobre está atado a `event_invitations.token`: no se acepta un sobre
//      de otra columna/tabla.
//   6. Lo vencido o corrupto se descarta como antes (el TTL se sigue aplicando).
//   7. Un fallo del cifrador NO degrada a texto plano: no se escribe nada.

const TOKEN = 'abcdef0123456789abcdef0123456789';
const OTHER_TOKEN = '0123456789abcdef0123456789abcdef';
const NOW = 1_700_000_000_000;
const KEY_A = new Uint8Array(32).fill(0x11);
const KEY_B = new Uint8Array(32).fill(0x22);

const deterministicRandom = (length: number) => new Uint8Array(length).fill(0x5a);

function installKey(key: Uint8Array) {
  setFieldCipher(createFieldCipher(key, deterministicRandom));
}

async function storedDoc(): Promise<Record<string, unknown> | null> {
  const raw = await AsyncStorage.getItem(PENDING_INVITE_KEY);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

beforeEach(async () => {
  resetFieldCrypto();
  await AsyncStorage.clear();
});

afterEach(() => {
  resetFieldCrypto();
});

describe('con llave de dispositivo', () => {
  it('guarda el token sellado y lo lee de vuelta', async () => {
    installKey(KEY_A);
    await expect(rememberPendingInvite(TOKEN, NOW)).resolves.toBe(true);

    const raw = await AsyncStorage.getItem(PENDING_INVITE_KEY);
    expect(raw).not.toBeNull();
    expect(raw as string).not.toContain(TOKEN);
    expect(raw as string).toContain('enc1.');

    await expect(readPendingInvite(NOW + 1000)).resolves.toBe(TOKEN);
  });

  it('el documento conserva la versión y el momento de guardado', async () => {
    installKey(KEY_A);
    await rememberPendingInvite(TOKEN, NOW);
    const doc = await storedDoc();
    expect(doc).toMatchObject({ v: 1, savedAt: NOW });
    expect(isSealed((doc as Record<string, unknown>).token)).toBe(true);
  });

  it('releer el estado no reescribe el disco en claro', async () => {
    installKey(KEY_A);
    await rememberPendingInvite(TOKEN, NOW);
    const before = await AsyncStorage.getItem(PENDING_INVITE_KEY);

    const state = await readPendingInviteState(NOW);
    expect(state).toMatchObject({ token: TOKEN, locked: false });
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBe(before);
    expect(before as string).not.toContain(TOKEN);
  });
});

describe('compatibilidad con lo escrito antes del hito', () => {
  it('lee un documento en claro y lo re-sella en la siguiente escritura', async () => {
    installKey(KEY_A);
    const legacy = serializePendingInvite(TOKEN, NOW);
    await AsyncStorage.setItem(PENDING_INVITE_KEY, legacy as string);
    await expect(readPendingInvite(NOW)).resolves.toBe(TOKEN);

    await rememberPendingInvite(OTHER_TOKEN, NOW + 10);
    const doc = await storedDoc();
    expect(isSealed((doc as Record<string, unknown>).token)).toBe(true);
    await expect(readPendingInvite(NOW + 20)).resolves.toBe(OTHER_TOKEN);
  });

  it('`serializePendingInvite` sigue siendo el formato en claro (documentado)', () => {
    const raw = serializePendingInvite(TOKEN, NOW);
    expect(JSON.parse(raw as string)).toEqual({ v: 1, token: TOKEN, savedAt: NOW });
  });
});

describe('sin llave instalada (mock/web/Expo Go)', () => {
  it('el sellado es identidad y el token se lee', async () => {
    await expect(rememberPendingInvite(TOKEN, NOW)).resolves.toBe(true);
    const raw = await AsyncStorage.getItem(PENDING_INVITE_KEY);
    expect(raw as string).toContain(TOKEN); // se advierte en la documentación
    await expect(readPendingInvite(NOW)).resolves.toBe(TOKEN);
  });

  it('un documento sellado sin llave queda bloqueado y NO se borra', async () => {
    installKey(KEY_A);
    await rememberPendingInvite(TOKEN, NOW);
    const sealedRaw = await AsyncStorage.getItem(PENDING_INVITE_KEY);
    resetFieldCrypto();

    const state = await readPendingInviteState(NOW);
    expect(state).toMatchObject({ token: null, locked: true });
    expect(state.error?.code).toBe('NO_KEY');
    await expect(readPendingInvite(NOW)).resolves.toBeNull();
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBe(sealedRaw);
  });
});

describe('llave ajena', () => {
  it('falla cerrado, conserva el documento y se recupera al volver la llave', async () => {
    installKey(KEY_A);
    await rememberPendingInvite(TOKEN, NOW);
    const sealedRaw = await AsyncStorage.getItem(PENDING_INVITE_KEY);

    installKey(KEY_B);
    const locked = await readPendingInviteState(NOW);
    expect(locked).toMatchObject({ token: null, locked: true });
    expect(locked.error?.code).toBe('AUTH');
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBe(sealedRaw);

    installKey(KEY_A);
    await expect(readPendingInvite(NOW)).resolves.toBe(TOKEN);
  });

  it('no acepta un sobre de otra columna aunque la llave sea la correcta', async () => {
    const cipher = createFieldCipher(KEY_A, deterministicRandom);
    const foreign = cipher.seal(TOKEN, aadFor('guests', 'invite_slug'));
    await AsyncStorage.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ v: 1, token: foreign, savedAt: NOW }),
    );

    setFieldCipher(cipher);
    const state = await readPendingInviteState(NOW);
    expect(state).toMatchObject({ token: null, locked: true });
    expect(state.error?.code).toBe('AUTH');
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.not.toBeNull();
  });
});

describe('vencimiento y corrupción', () => {
  it('un documento sellado y vencido se descarta', async () => {
    installKey(KEY_A);
    await rememberPendingInvite(TOKEN, NOW);
    await expect(readPendingInvite(NOW + PENDING_INVITE_TTL_MS)).resolves.toBeNull();
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBeNull();
  });

  it('un sobre válido con contenido que no es token se descarta como corrupto', async () => {
    installKey(KEY_A);
    const bad = serializeSealedPendingInvite('no-es-un-token', NOW);
    expect(bad).toBeNull();

    const cipher = createFieldCipher(KEY_A, deterministicRandom);
    const notAToken = cipher.seal('no-es-un-token', aadFor('event_invitations', 'token'));
    await AsyncStorage.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ v: 1, token: notAToken, savedAt: NOW }),
    );
    setFieldCipher(cipher);

    const state = await readPendingInviteState(NOW);
    expect(state).toMatchObject({ token: null, locked: false });
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBeNull();
  });

  it('JSON corrupto no bloquea ni borra por sí mismo en la lectura pura', () => {
    installKey(KEY_A);
    expect(openPendingInvite('{roto', NOW)).toEqual({ token: null, savedAt: null, locked: false });
  });

  it('lee un valor corrupto del storage, lo descarta y no rompe', async () => {
    await AsyncStorage.setItem(PENDING_INVITE_KEY, '{roto');
    await expect(readPendingInvite(NOW)).resolves.toBeNull();
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBeNull();
  });
});

describe('fallo del cifrador', () => {
  it('no degrada a texto plano: no escribe nada y devuelve false', async () => {
    setFieldCipher({
      algorithm: 'aes-256-gcm',
      seal() {
        throw new Error('sin entropía');
      },
      open() {
        throw new Error('sin entropía');
      },
    });

    await expect(rememberPendingInvite(TOKEN, NOW)).resolves.toBe(false);
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBeNull();
  });
});
