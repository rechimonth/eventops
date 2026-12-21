import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  MEMBERS_OUTBOX_DEAD_MAX,
  MEMBERS_OUTBOX_MAX,
  clearMemberOps,
  enqueueMemberOp,
  enqueueMemberOpPersistent,
  flushMemberOps,
  loadDeadMemberOps,
  loadMemberOps,
  memberOpKey,
  normalizeMemberOp,
  parseMemberOps,
  pendingMemberOps,
  pendingMemberOpsCount,
  saveDeadMemberOps,
  saveMemberOps,
  serializeMemberOps,
  type MemberOp,
  type MemberWriteClient,
} from '../src/lib/membersOutbox';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 35: outbox de escrituras de colaboradores. Cubre el coalescing por fila,
// la (de)serialización tolerante, el drenaje (éxito / reintentable que detiene /
// permanente a cuarentena) y la persistencia real contra el mock de AsyncStorage.

const EV_A = '11111111-1111-4111-8111-111111111111';
const EV_B = '22222222-2222-4222-8222-222222222222';
const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const NOW = 1_700_000_000_000;

function role(eventId: string, userId: string, value: 'manager' | 'staff' = 'staff', at = NOW): MemberOp {
  return { eventId, userId, kind: 'role', role: value, queuedAt: at };
}
function remove(eventId: string, userId: string, at = NOW): MemberOp {
  return { eventId, userId, kind: 'remove', queuedAt: at };
}
function upsert(eventId: string, userId: string, value: 'manager' | 'staff' = 'staff', at = NOW): MemberOp {
  return { eventId, userId, kind: 'upsert', role: value, queuedAt: at };
}

const networkError = () => new TypeError('Network request failed');
const rlsError = () => ({ message: 'new row violates row-level security policy', code: '42501' });
const serverError = () => ({ message: 'internal error', status: 503 });

function makeClient(overrides: Partial<MemberWriteClient> = {}) {
  return {
    upsert: jest.fn(async () => {}),
    setRole: jest.fn(async () => {}),
    remove: jest.fn(async () => {}),
    ...overrides,
  } as Required<MemberWriteClient> & MemberWriteClient;
}

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('normalizeMemberOp', () => {
  it('acepta role, upsert y remove válidos', () => {
    expect(normalizeMemberOp(role(EV_A, U1))).toEqual(role(EV_A, U1));
    expect(normalizeMemberOp(upsert(EV_A, U1, 'manager'))).toEqual(upsert(EV_A, U1, 'manager'));
    expect(normalizeMemberOp(remove(EV_A, U1))).toEqual(remove(EV_A, U1));
  });

  it('descarta ids vacíos y kinds desconocidos', () => {
    expect(normalizeMemberOp({ eventId: ' ', userId: U1, kind: 'role', role: 'staff' })).toBeNull();
    expect(normalizeMemberOp({ eventId: EV_A, userId: '', kind: 'role', role: 'staff' })).toBeNull();
    expect(normalizeMemberOp({ eventId: EV_A, userId: U1, kind: 'delete', role: 'staff' })).toBeNull();
    expect(normalizeMemberOp(null)).toBeNull();
  });

  it('exige un rol válido para role/upsert pero no para remove', () => {
    expect(normalizeMemberOp({ eventId: EV_A, userId: U1, kind: 'role' })).toBeNull();
    expect(normalizeMemberOp({ eventId: EV_A, userId: U1, kind: 'role', role: 'owner' })).toBeNull();
    expect(
      normalizeMemberOp({ eventId: EV_A, userId: U1, kind: 'remove', role: 'owner' }, NOW),
    ).toEqual(remove(EV_A, U1));
  });

  it('completa queuedAt inválido con now', () => {
    const op = normalizeMemberOp(
      { eventId: EV_A, userId: U1, kind: 'role', role: 'staff', queuedAt: Number.NaN },
      NOW,
    );
    expect(op?.queuedAt).toBe(NOW);
  });
});

describe('enqueueMemberOp (dedupe por fila)', () => {
  it('agrega una fila nueva al final', () => {
    const q = enqueueMemberOp([], role(EV_A, U1));
    expect(q).toHaveLength(1);
    expect(q[0]).toEqual(role(EV_A, U1));
  });

  it('dos cambios de rol dejan el último rol (una sola entrada)', () => {
    let q = enqueueMemberOp([], role(EV_A, U1, 'staff'));
    q = enqueueMemberOp(q, role(EV_A, U1, 'manager', NOW + 1));
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ kind: 'role', role: 'manager' });
  });

  it('upsert seguido de role conserva upsert con el rol nuevo', () => {
    let q = enqueueMemberOp([], upsert(EV_A, U1, 'staff'));
    q = enqueueMemberOp(q, role(EV_A, U1, 'manager', NOW + 1));
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ kind: 'upsert', role: 'manager' });
  });

  it('role seguido de remove deja solo la baja, sin rol', () => {
    let q = enqueueMemberOp([], role(EV_A, U1));
    q = enqueueMemberOp(q, remove(EV_A, U1, NOW + 1));
    expect(q).toHaveLength(1);
    expect(q[0].kind).toBe('remove');
    expect(q[0].role).toBeUndefined();
  });

  it('upsert seguido de remove deja solo la baja', () => {
    let q = enqueueMemberOp([], upsert(EV_A, U1));
    q = enqueueMemberOp(q, remove(EV_A, U1, NOW + 1));
    expect(q).toHaveLength(1);
    expect(q[0].kind).toBe('remove');
  });

  it('remove seguido de role NO resucita al colaborador', () => {
    let q = enqueueMemberOp([], remove(EV_A, U1));
    q = enqueueMemberOp(q, role(EV_A, U1, 'manager', NOW + 1));
    expect(q).toHaveLength(1);
    expect(q[0].kind).toBe('remove');
  });

  it('remove seguido de un alta explícita (upsert) sí lo vuelve a agregar', () => {
    let q = enqueueMemberOp([], remove(EV_A, U1));
    q = enqueueMemberOp(q, upsert(EV_A, U1, 'manager', NOW + 1));
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ kind: 'upsert', role: 'manager' });
  });

  it('aísla filas por usuario y por evento', () => {
    let q = enqueueMemberOp([], role(EV_A, U1));
    q = enqueueMemberOp(q, role(EV_A, U2));
    q = enqueueMemberOp(q, role(EV_B, U1));
    expect(q.map((o) => memberOpKey(o))).toEqual([
      `${EV_A}:${U1}`,
      `${EV_A}:${U2}`,
      `${EV_B}:${U1}`,
    ]);
  });

  it('ignora operaciones inválidas sin tocar la cola', () => {
    const before = [role(EV_A, U1)];
    const q = enqueueMemberOp(before, { ...role(EV_A, U2), role: 'owner' as never });
    expect(q).toEqual(before);
  });

  it('recorta la cola al tope, descartando lo más viejo', () => {
    let q: MemberOp[] = [];
    for (let i = 0; i < MEMBERS_OUTBOX_MAX + 5; i++) {
      q = enqueueMemberOp(q, role(EV_A, `${i}`, 'staff', NOW + i));
    }
    expect(q).toHaveLength(MEMBERS_OUTBOX_MAX);
    expect(q[0].userId).toBe('5');
  });
});

describe('serialize/parse', () => {
  it('hace round-trip y descarta filas inválidas', () => {
    const raw = serializeMemberOps([role(EV_A, U1), { ...remove(EV_A, U2) }, { bad: true } as never]);
    const parsed = parseMemberOps(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].kind).toBe('role');
    expect(parsed[1].kind).toBe('remove');
  });

  it('JSON corrupto, versión distinta o sin ops devuelven []', () => {
    expect(parseMemberOps('{not json')).toEqual([]);
    expect(parseMemberOps(JSON.stringify({ v: 99, ops: [role(EV_A, U1)] }))).toEqual([]);
    expect(parseMemberOps(JSON.stringify({ v: 1, ops: 'nope' }))).toEqual([]);
    expect(parseMemberOps(null)).toEqual([]);
  });
});

describe('flushMemberOps', () => {
  it('aplica todo en orden y deja la cola vacía', async () => {
    const client = makeClient();
    const ops = [role(EV_A, U1, 'staff'), remove(EV_A, U2), upsert(EV_B, U1, 'manager')];
    const summary = await flushMemberOps(ops, client);

    expect(summary).toMatchObject({ applied: 3, remaining: [], dead: [], stopped: false });
    expect(client.setRole).toHaveBeenCalledWith(EV_A, U1, 'staff');
    expect(client.remove).toHaveBeenCalledWith(EV_A, U2);
    expect(client.upsert).toHaveBeenCalledWith(EV_B, U1, 'manager');
  });

  it('un fallo de red detiene el drenaje y conserva la operación fallida y las de atrás', async () => {
    const client = makeClient({
      setRole: jest.fn(async (_e, userId) => {
        if (userId === U2) throw networkError();
      }),
    });
    const ops = [role(EV_A, U1), role(EV_A, U2), remove(EV_A, U1)];
    const summary = await flushMemberOps(ops, client);

    expect(summary.applied).toBe(1);
    expect(summary.stopped).toBe(true);
    expect(summary.dead).toEqual([]);
    expect(summary.remaining.map((o) => o.userId)).toEqual([U2, U1]);
    expect(summary.failures[0].failure.kind).toBe('offline');
    // La tercera nunca se intentó porque el drenaje se detuvo.
    expect(client.remove).not.toHaveBeenCalled();
  });

  it('un fallo permanente (RLS) pasa a cuarentena y el drenaje sigue', async () => {
    const client = makeClient({
      setRole: jest.fn(async (_e, userId) => {
        if (userId === U2) throw rlsError();
      }),
    });
    const ops = [role(EV_A, U1), role(EV_A, U2), remove(EV_A, U1)];
    const summary = await flushMemberOps(ops, client);

    expect(summary.applied).toBe(2);
    expect(summary.stopped).toBe(false);
    // HITO 36: la cuarentena conserva el motivo real del rechazo.
    expect(summary.dead).toEqual([{ ...ops[1], reason: 'forbidden' }]);
    expect(summary.remaining).toEqual([]);
    expect(summary.failures[0].failure.kind).toBe('forbidden');
    expect(client.remove).toHaveBeenCalledWith(EV_A, U1);
  });

  it('un 5xx es reintentable y detiene el drenaje', async () => {
    const client = makeClient({
      remove: jest.fn(async () => {
        throw serverError();
      }),
    });
    const summary = await flushMemberOps([remove(EV_A, U1), remove(EV_A, U2)], client);
    expect(summary.applied).toBe(0);
    expect(summary.stopped).toBe(true);
    expect(summary.remaining).toHaveLength(2);
    expect(summary.failures[0].failure.kind).toBe('server');
  });

  it('cola vacía devuelve un resumen neutro', async () => {
    const client = makeClient();
    const summary = await flushMemberOps([], client);
    expect(summary).toMatchObject({ applied: 0, remaining: [], dead: [], stopped: false });
  });
});

describe('persistencia (AsyncStorage)', () => {
  it('encola en disco y deduplica por fila', async () => {
    await enqueueMemberOpPersistent(role(EV_A, U1, 'staff'));
    await enqueueMemberOpPersistent(role(EV_A, U1, 'manager'));
    const ops = await loadMemberOps();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'role', role: 'manager' });
  });

  it('filtra pendientes por evento y cuenta', async () => {
    await enqueueMemberOpPersistent(role(EV_A, U1));
    await enqueueMemberOpPersistent(remove(EV_B, U2));
    expect(await pendingMemberOpsCount()).toBe(2);
    expect(await pendingMemberOpsCount(EV_A)).toBe(1);
    expect((await pendingMemberOps(EV_A))[0].userId).toBe(U1);
  });

  it('el resultado de un drenaje se persiste (aplicadas se quitan, pendientes quedan)', async () => {
    await enqueueMemberOpPersistent(role(EV_A, U1));
    await enqueueMemberOpPersistent(remove(EV_A, U2));
    const client = makeClient();

    const ops = await loadMemberOps();
    const summary = await flushMemberOps(ops, client);
    await saveMemberOps(summary.remaining);

    expect(summary.applied).toBe(2);
    expect(await pendingMemberOpsCount()).toBe(0);
  });

  it('la cuarentena sobrevive y se recorta al tope', async () => {
    await saveDeadMemberOps([remove(EV_A, U1)]);
    expect(await loadDeadMemberOps()).toHaveLength(1);

    const many: MemberOp[] = [];
    for (let i = 0; i < MEMBERS_OUTBOX_DEAD_MAX + 10; i++) many.push(remove(EV_A, `${i}`));
    await saveDeadMemberOps(many);
    expect(await loadDeadMemberOps()).toHaveLength(MEMBERS_OUTBOX_DEAD_MAX);
  });

  it('clearMemberOps vacía la cola', async () => {
    await enqueueMemberOpPersistent(role(EV_A, U1));
    await clearMemberOps();
    expect(await pendingMemberOpsCount()).toBe(0);
  });
});
