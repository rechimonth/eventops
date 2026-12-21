import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  MEMBERS_CACHE_PREFIX,
  MEMBERS_CACHE_TTL_MS,
  clearMembersSnapshot,
  isMembersSnapshotStale,
  loadMembersSnapshot,
  membersCacheKey,
  parseMembersSnapshot,
  resolveMembersWithCache,
  saveMembersSnapshot,
  serializeMembersSnapshot,
} from '../src/lib/membersCache';
import type { EventMember } from '../src/lib/members';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 30: la plantilla de colaboradores debe poder leerse sin conexión. Estos
// tests cubren la validación pura de la instantánea, su persistencia por evento
// y la política de fallback (solo red; nunca se oculta un error de RLS/auth).

const EV_A = '11111111-1111-4111-8111-111111111111';
const EV_B = '22222222-2222-4222-8222-222222222222';
const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const NOW = 1_700_000_000_000;

function member(eventId: string, userId: string, role: EventMember['role']): EventMember {
  return { eventId, userId, role };
}

const networkError = () => new TypeError('Network request failed');
const rlsError = () => ({ message: 'new row violates row-level security policy', code: '42501' });

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('membersCache — serialización pura', () => {
  it('round-trip preserva filas y savedAt', () => {
    const members = [member(EV_A, U1, 'manager'), member(EV_A, U2, 'staff')];
    const parsed = parseMembersSnapshot(serializeMembersSnapshot(members, NOW));
    expect(parsed).not.toBeNull();
    expect(parsed!.savedAt).toBe(NOW);
    expect(parsed!.members).toEqual(members);
  });

  it('JSON inválido -> null', () => {
    expect(parseMembersSnapshot('not json{')).toBeNull();
    expect(parseMembersSnapshot('')).toBeNull();
    expect(parseMembersSnapshot(null)).toBeNull();
  });

  it('versión desconocida -> null', () => {
    expect(parseMembersSnapshot(JSON.stringify({ v: 99, savedAt: NOW, members: [] }))).toBeNull();
  });

  it('savedAt no finito -> null', () => {
    expect(parseMembersSnapshot(JSON.stringify({ v: 1, savedAt: 'x', members: [] }))).toBeNull();
  });

  it('descarta filas inválidas pero conserva las válidas', () => {
    const raw = JSON.stringify({
      v: 1,
      savedAt: NOW,
      members: [
        member(EV_A, U1, 'manager'),
        { eventId: EV_A, userId: '', role: 'staff' }, // userId vacío
        { eventId: EV_A, userId: U2, role: 'owner' }, // rol no de membresía
        { eventId: '', userId: U2, role: 'staff' }, // eventId vacío
        { eventId: EV_A, userId: 'not-a-uuid-but-string', role: 'staff' }, // string no vacío: válido
      ],
    });
    const parsed = parseMembersSnapshot(raw)!;
    expect(parsed.members.map((x) => `${x.userId}:${x.role}`)).toEqual([
      `${U1}:manager`,
      'not-a-uuid-but-string:staff',
    ]);
  });

  it('deduplica por (eventId,userId) conservando la última', () => {
    const raw = JSON.stringify({
      v: 1,
      savedAt: NOW,
      members: [member(EV_A, U1, 'staff'), member(EV_A, U1, 'manager')],
    });
    const parsed = parseMembersSnapshot(raw)!;
    expect(parsed.members).toHaveLength(1);
    expect(parsed.members[0].role).toBe('manager');
  });
});

describe('membersCache — persistencia por evento', () => {
  it('guarda y recupera una instantánea', async () => {
    const ok = await saveMembersSnapshot(EV_A, [member(EV_A, U1, 'manager')], NOW);
    expect(ok).toBe(true);
    const snap = await loadMembersSnapshot(EV_A);
    expect(snap!.savedAt).toBe(NOW);
    expect(snap!.members).toHaveLength(1);
    expect(await AsyncStorage.getItem(membersCacheKey(EV_A))).not.toBeNull();
  });

  it('la caché de un evento no contamina a otro', async () => {
    await saveMembersSnapshot(EV_A, [member(EV_A, U1, 'manager')], NOW);
    expect(await loadMembersSnapshot(EV_B)).toBeNull();
  });

  it('clear elimina la copia', async () => {
    await saveMembersSnapshot(EV_A, [member(EV_A, U1, 'manager')], NOW);
    await clearMembersSnapshot(EV_A);
    expect(await loadMembersSnapshot(EV_A)).toBeNull();
  });

  it('eventId vacío no escribe', async () => {
    expect(await saveMembersSnapshot('   ', [member(EV_A, U1, 'manager')], NOW)).toBe(false);
    expect(await AsyncStorage.getAllKeys()).toEqual([]);
  });

  it('usa el prefijo por evento', () => {
    expect(membersCacheKey(EV_A)).toBe(`${MEMBERS_CACHE_PREFIX}${EV_A}`);
  });
});

describe('isMembersSnapshotStale', () => {
  it('fresco dentro del TTL, viejo fuera', () => {
    expect(isMembersSnapshotStale(NOW, NOW + 1000)).toBe(false);
    expect(isMembersSnapshotStale(NOW, NOW + MEMBERS_CACHE_TTL_MS + 1)).toBe(true);
    expect(isMembersSnapshotStale(Number.NaN)).toBe(true);
  });
});

describe('resolveMembersWithCache — política de fallback', () => {
  it('con red: devuelve fresco y persiste la copia', async () => {
    const fresh = [member(EV_A, U1, 'manager')];
    const result = await resolveMembersWithCache(EV_A, async () => fresh, NOW);
    expect(result.fromCache).toBe(false);
    expect(result.members).toEqual(fresh);
    const snap = await loadMembersSnapshot(EV_A);
    expect(snap!.members).toEqual(fresh);
    expect(snap!.savedAt).toBe(NOW);
  });

  it('sin red pero con copia: devuelve la copia marcada', async () => {
    await saveMembersSnapshot(EV_A, [member(EV_A, U2, 'staff')], NOW - 5000);
    const result = await resolveMembersWithCache(EV_A, async () => {
      throw networkError();
    });
    expect(result.fromCache).toBe(true);
    expect(result.savedAt).toBe(NOW - 5000);
    expect(result.members).toEqual([member(EV_A, U2, 'staff')]);
  });

  it('sin red y sin copia: propaga el error', async () => {
    await expect(
      resolveMembersWithCache(EV_A, async () => {
        throw networkError();
      }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('error de RLS con copia presente NO se oculta con la caché', async () => {
    await saveMembersSnapshot(EV_A, [member(EV_A, U1, 'manager')], NOW);
    await expect(
      resolveMembersWithCache(EV_A, async () => {
        throw rlsError();
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('la copia de otro evento no rescata un fallo de red', async () => {
    await saveMembersSnapshot(EV_A, [member(EV_A, U1, 'manager')], NOW);
    await expect(
      resolveMembersWithCache(EV_B, async () => {
        throw networkError();
      }),
    ).rejects.toBeInstanceOf(TypeError);
  });
});
