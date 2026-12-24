import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  PENDING_INVITE_KEY,
  PENDING_INVITE_TTL_MS,
  clearPendingInvite,
  parsePendingInvite,
  readPendingInvite,
  rememberPendingInvite,
  resolvePostLoginRoute,
  serializePendingInvite,
} from '../src/lib/pendingInvite';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 34: el token de invitación debe sobrevivir al login. Estos tests cubren
// el formato persistido, el vencimiento, la decisión de ruta post-login y el
// ciclo real contra el mock de AsyncStorage (guardar, leer, limpiar).

const TOKEN = 'abcdef0123456789abcdef0123456789';
const NOW = 1_700_000_000_000;

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('serializePendingInvite', () => {
  it('serializa un token válido con versión y timestamp', () => {
    const raw = serializePendingInvite(TOKEN, NOW);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string)).toEqual({ v: 1, token: TOKEN, savedAt: NOW });
  });

  it('rechaza tokens mal formados', () => {
    expect(serializePendingInvite('', NOW)).toBeNull();
    expect(serializePendingInvite('ABCDEF0123456789abcdef0123456789', NOW)).toBeNull();
    expect(serializePendingInvite('abc', NOW)).toBeNull();
    expect(serializePendingInvite(null, NOW)).toBeNull();
  });

  it('rechaza un savedAt no finito', () => {
    expect(serializePendingInvite(TOKEN, Number.NaN)).toBeNull();
    expect(serializePendingInvite(TOKEN, Infinity)).toBeNull();
  });
});

describe('parsePendingInvite', () => {
  it('acepta una entrada fresca', () => {
    expect(parsePendingInvite(serializePendingInvite(TOKEN, NOW), NOW + 1000)).toEqual({
      token: TOKEN,
      savedAt: NOW,
    });
  });

  it('rechaza JSON corrupto, nulo o de tipo equivocado', () => {
    expect(parsePendingInvite(null, NOW)).toBeNull();
    expect(parsePendingInvite('', NOW)).toBeNull();
    expect(parsePendingInvite('{not json', NOW)).toBeNull();
    expect(parsePendingInvite('"texto"', NOW)).toBeNull();
  });

  it('rechaza una versión desconocida', () => {
    expect(parsePendingInvite(JSON.stringify({ v: 2, token: TOKEN, savedAt: NOW }), NOW)).toBeNull();
  });

  it('rechaza token inválido o savedAt ausente', () => {
    expect(parsePendingInvite(JSON.stringify({ v: 1, token: 'nope', savedAt: NOW }), NOW)).toBeNull();
    expect(parsePendingInvite(JSON.stringify({ v: 1, token: TOKEN }), NOW)).toBeNull();
  });

  it('vence exactamente al cumplirse el TTL', () => {
    const raw = serializePendingInvite(TOKEN, NOW);
    expect(parsePendingInvite(raw, NOW + PENDING_INVITE_TTL_MS - 1)).not.toBeNull();
    expect(parsePendingInvite(raw, NOW + PENDING_INVITE_TTL_MS)).toBeNull();
  });
});

describe('resolvePostLoginRoute', () => {
  it('retoma la invitación con un token válido', () => {
    expect(resolvePostLoginRoute(TOKEN)).toBe(`/invite/${TOKEN}`);
  });

  it('manda al panel sin token o con token inválido', () => {
    expect(resolvePostLoginRoute(null)).toBe('/(organizer)/dashboard');
    expect(resolvePostLoginRoute(undefined)).toBe('/(organizer)/dashboard');
    expect(resolvePostLoginRoute('basura')).toBe('/(organizer)/dashboard');
  });
});

describe('ciclo en AsyncStorage', () => {
  it('guarda y lee el token pendiente', async () => {
    await expect(rememberPendingInvite(TOKEN, NOW)).resolves.toBe(true);
    await expect(readPendingInvite(NOW + 1000)).resolves.toBe(TOKEN);
  });

  it('no guarda un token inválido', async () => {
    await expect(rememberPendingInvite('no-es-token', NOW)).resolves.toBe(false);
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBeNull();
  });

  it('limpiar borra el token', async () => {
    await rememberPendingInvite(TOKEN, NOW);
    await clearPendingInvite();
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBeNull();
    await expect(readPendingInvite(NOW)).resolves.toBeNull();
  });

  it('leer un token vencido lo descarta del storage', async () => {
    await rememberPendingInvite(TOKEN, NOW);
    await expect(readPendingInvite(NOW + PENDING_INVITE_TTL_MS)).resolves.toBeNull();
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBeNull();
  });

  it('leer un valor corrupto lo descarta y no rompe', async () => {
    await AsyncStorage.setItem(PENDING_INVITE_KEY, '{roto');
    await expect(readPendingInvite(NOW)).resolves.toBeNull();
    await expect(AsyncStorage.getItem(PENDING_INVITE_KEY)).resolves.toBeNull();
  });

  it('un storage que falla no lanza', async () => {
    const spy = jest.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('boom'));
    await expect(readPendingInvite(NOW)).resolves.toBeNull();
    spy.mockRestore();
  });
});
