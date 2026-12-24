import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  MEMBERS_OUTBOX_DEAD_MAX,
  MEMBERS_OUTBOX_MAX,
  flushMemberOps,
  loadDeadMemberOps,
  loadMemberOps,
  memberOpKey,
  saveDeadMemberOps,
  saveMemberOps,
  type MemberOp,
} from '../src/lib/membersOutbox';
import {
  describeMemberOp,
  describeMemberOpReason,
  discardDeadMemberOps,
  discardDeadMemberOpsPersistent,
  filterMemberOpsByEvent,
  listDeadMemberOps,
  mergeDeadMemberOps,
  requeueDeadMemberOps,
  requeueDeadMemberOpsPersistent,
} from '../src/lib/membersDeadLetter';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 36: la cuarentena del outbox de colaboradores deja de ser un número
// invisible. Cubre la lógica pura (reintentar / descartar / fusionar), su efecto
// real en el drenaje y la persistencia contra el mock de AsyncStorage.

const EV_A = '11111111-1111-4111-8111-111111111111';
const EV_B = '22222222-2222-4222-8222-222222222222';
const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const NOW = 1_700_000_000_000;

function op(over: Partial<MemberOp> = {}): MemberOp {
  return {
    eventId: EV_A,
    userId: U1,
    kind: 'role',
    role: 'manager',
    queuedAt: NOW - 10_000,
    ...over,
  };
}

function deadOp(over: Partial<MemberOp> = {}): MemberOp {
  return op({ reason: 'forbidden', ...over });
}

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('requeueDeadMemberOps (lógica pura)', () => {
  test('devuelve toda la cuarentena a la cola, limpia el motivo y marca la hora actual', () => {
    const dead = [deadOp({ userId: U1 }), deadOp({ userId: U2, kind: 'remove' })];

    const result = requeueDeadMemberOps(dead, [], NOW);

    expect(result.requeued).toEqual([memberOpKey(dead[0]), memberOpKey(dead[1])]);
    expect(result.dead).toEqual([]);
    expect(result.active).toHaveLength(2);
    for (const entry of result.active) {
      expect(entry.reason).toBeUndefined();
      expect(entry.queuedAt).toBe(NOW);
    }
  });

  test('sin claves concretas deja intacto lo que no se pidió', () => {
    const dead = [deadOp({ userId: U1 }), deadOp({ userId: U2 })];

    const result = requeueDeadMemberOps(dead, [], NOW, [memberOpKey(dead[1])]);

    expect(result.requeued).toEqual([memberOpKey(dead[1])]);
    expect(result.dead).toHaveLength(1);
    expect(result.dead[0].userId).toBe(U1);
    expect(result.active).toHaveLength(1);
    expect(result.active[0].userId).toBe(U2);
  });

  test('una clave inexistente no toca nada', () => {
    const dead = [deadOp({ userId: U1 })];

    const result = requeueDeadMemberOps(dead, [], NOW, ['evento-que-no-existe:otro']);

    expect(result.requeued).toEqual([]);
    expect(result.dead).toHaveLength(1);
    expect(result.active).toEqual([]);
  });

  test('si la cola ya tiene una intención igual o más nueva, se omite y se conserva', () => {
    const dead = [deadOp({ userId: U1, queuedAt: NOW - 5000 })];
    const active = [op({ userId: U1, kind: 'remove', queuedAt: NOW - 1000 })];

    const result = requeueDeadMemberOps(dead, active, NOW);

    expect(result.requeued).toEqual([]);
    expect(result.skipped).toEqual([memberOpKey(dead[0])]);
    // No se borra sola: el descarte tiene que ser explícito.
    expect(result.dead).toHaveLength(1);
    expect(result.active).toHaveLength(1);
    expect(result.active[0].kind).toBe('remove');
  });

  test('si la entrada en cuarentena es más nueva, reemplaza a la de la cola', () => {
    const dead = [deadOp({ userId: U1, kind: 'remove', queuedAt: NOW - 1000 })];
    const active = [op({ userId: U1, kind: 'role', role: 'manager', queuedAt: NOW - 5000 })];

    const result = requeueDeadMemberOps(dead, active, NOW);

    expect(result.requeued).toEqual([memberOpKey(dead[0])]);
    expect(result.active).toHaveLength(1);
    expect(result.active[0].kind).toBe('remove');
    expect(result.dead).toEqual([]);
  });

  test('no duplica filas distintas ni mezcla eventos', () => {
    const dead = [
      deadOp({ eventId: EV_A, userId: U1 }),
      deadOp({ eventId: EV_B, userId: U1 }),
    ];

    const result = requeueDeadMemberOps(dead, [], NOW);

    expect(result.active).toHaveLength(2);
    expect(new Set(result.active.map(memberOpKey)).size).toBe(2);
  });

  test('el tope de cola descarta las intenciones más antiguas, nunca la reintentada', () => {
    // Cola llena: `user-0` es la intención más antigua y `user-N` la más nueva.
    const active: MemberOp[] = [];
    for (let i = 0; i < MEMBERS_OUTBOX_MAX; i++) {
      active.push(op({ userId: `user-${i}`, queuedAt: NOW - 200_000 + i }));
    }
    const dead = [deadOp({ userId: U1, queuedAt: NOW - 900_000 })];

    const result = requeueDeadMemberOps(dead, active, NOW);

    expect(result.requeued).toEqual([memberOpKey(dead[0])]);
    expect(result.active).toHaveLength(MEMBERS_OUTBOX_MAX);
    // La reintentada sobrevive porque se re-marca con la hora actual.
    expect(result.active.some((entry) => entry.userId === U1)).toBe(true);
    // La más antigua es la que cae.
    expect(result.active.some((entry) => entry.userId === 'user-0')).toBe(false);
  });
});

describe('discardDeadMemberOps (lógica pura)', () => {
  test('descarta solo las claves pedidas', () => {
    const dead = [deadOp({ userId: U1 }), deadOp({ userId: U2 })];

    const result = discardDeadMemberOps(dead, [memberOpKey(dead[0])]);

    expect(result.discarded).toEqual([memberOpKey(dead[0])]);
    expect(result.dead).toHaveLength(1);
    expect(result.dead[0].userId).toBe(U2);
  });

  test('sin claves es un no-op: no existe el borrado masivo implícito', () => {
    const dead = [deadOp({ userId: U1 }), deadOp({ userId: U2 })];

    const result = discardDeadMemberOps(dead, []);

    expect(result.discarded).toEqual([]);
    expect(result.dead).toHaveLength(2);
  });
});

describe('mergeDeadMemberOps', () => {
  test('una fila repetida deja una sola entrada, la más nueva', () => {
    const existing = [deadOp({ userId: U1, kind: 'role', queuedAt: NOW - 9000 })];
    const incoming = [deadOp({ userId: U1, kind: 'remove', queuedAt: NOW - 1000, reason: 'schema' })];

    const merged = mergeDeadMemberOps(existing, incoming);

    expect(merged).toHaveLength(1);
    expect(merged[0].kind).toBe('remove');
    expect(merged[0].reason).toBe('schema');
  });

  test('una entrada más vieja no pisa a la que ya estaba', () => {
    const existing = [deadOp({ userId: U1, kind: 'remove', queuedAt: NOW - 1000 })];
    const incoming = [deadOp({ userId: U1, kind: 'role', queuedAt: NOW - 9000 })];

    const merged = mergeDeadMemberOps(existing, incoming);

    expect(merged).toHaveLength(1);
    expect(merged[0].kind).toBe('remove');
  });

  test('respeta el tope conservando las más nuevas', () => {
    const existing: MemberOp[] = [];
    for (let i = 0; i < MEMBERS_OUTBOX_DEAD_MAX; i++) {
      existing.push(deadOp({ userId: `old-${i}`, queuedAt: NOW - 100_000 - i }));
    }
    const incoming = [deadOp({ userId: 'nuevo', queuedAt: NOW })];

    const merged = mergeDeadMemberOps(existing, incoming);

    expect(merged).toHaveLength(MEMBERS_OUTBOX_DEAD_MAX);
    expect(merged.some((entry) => entry.userId === 'nuevo')).toBe(true);
  });
});

describe('describeMemberOp / describeMemberOpReason', () => {
  test('describe la intención en lenguaje del organizador', () => {
    expect(describeMemberOp(op({ kind: 'upsert', role: 'staff' }))).toBe('Alta como Staff (solo lectura)');
    expect(describeMemberOp(op({ kind: 'role', role: 'manager' }))).toBe('Cambio de rol a Gestor');
    expect(describeMemberOp(op({ kind: 'remove' }))).toBe('Baja del evento');
  });

  test('explica el motivo de la cuarentena y no inventa uno ausente', () => {
    expect(describeMemberOpReason('forbidden')).toBe('Sin permiso (RLS)');
    expect(describeMemberOpReason('schema')).toBe('Esquema desactualizado');
    expect(describeMemberOpReason(undefined)).toBeNull();
  });
});

describe('filterMemberOpsByEvent', () => {
  test('separa por evento y tolera espacios', () => {
    const ops = [op({ eventId: EV_A }), op({ eventId: EV_B }), op({ eventId: EV_A, userId: U2 })];

    expect(filterMemberOpsByEvent(ops, EV_A)).toHaveLength(2);
    expect(filterMemberOpsByEvent(ops, ` ${EV_B} `)).toHaveLength(1);
    expect(filterMemberOpsByEvent(ops, 'otro')).toEqual([]);
  });
});

describe('el drenaje guarda el motivo real (HITO 36)', () => {
  test('un 403 va a cuarentena con reason "forbidden" y no se reintenta', async () => {
    const ops = [op({ userId: U1 })];

    const summary = await flushMemberOps(ops, {
      upsert: async () => {},
      setRole: async () => {
        throw Object.assign(new Error('new row violates row-level security policy'), { status: 403 });
      },
      remove: async () => {},
    });

    expect(summary.dead).toHaveLength(1);
    expect(summary.dead[0].reason).toBe('forbidden');
    expect(summary.remaining).toEqual([]);
    expect(summary.stopped).toBe(false);
  });

  test('una tabla ausente va a cuarentena con reason "schema"', async () => {
    const ops = [op({ kind: 'remove' })];

    const summary = await flushMemberOps(ops, {
      upsert: async () => {},
      setRole: async () => {},
      remove: async () => {
        throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
      },
    });

    expect(summary.dead[0].reason).toBe('schema');
  });

  test('un fallo de red no toca la cuarentena: se conserva en la cola', async () => {
    const ops = [op({ userId: U1 })];

    const summary = await flushMemberOps(ops, {
      upsert: async () => {},
      setRole: async () => {
        throw new Error('Network request failed');
      },
      remove: async () => {},
    });

    expect(summary.dead).toEqual([]);
    expect(summary.stopped).toBe(true);
    expect(summary.remaining).toHaveLength(1);
  });
});

describe('persistencia de la cuarentena (AsyncStorage)', () => {
  test('reintentar mueve la operación de cuarentena a la cola en disco', async () => {
    await saveDeadMemberOps([deadOp({ userId: U1 })]);
    await saveMemberOps([]);

    const result = await requeueDeadMemberOpsPersistent(undefined, NOW);

    expect(result.requeued).toEqual([memberOpKey(deadOp({ userId: U1 }))]);
    expect(await loadDeadMemberOps()).toEqual([]);
    const active = await loadMemberOps();
    expect(active).toHaveLength(1);
    expect(active[0].reason).toBeUndefined();
    expect(active[0].queuedAt).toBe(NOW);
  });

  test('descartar persiste el resto y elimina solo la clave pedida', async () => {
    await saveDeadMemberOps([deadOp({ userId: U1 }), deadOp({ userId: U2 })]);

    const result = await discardDeadMemberOpsPersistent([memberOpKey(deadOp({ userId: U1 }))], NOW);

    expect(result.discarded).toHaveLength(1);
    const dead = await loadDeadMemberOps();
    expect(dead).toHaveLength(1);
    expect(dead[0].userId).toBe(U2);
  });

  test('listDeadMemberOps filtra por evento para la pantalla actual', async () => {
    await saveDeadMemberOps([deadOp({ eventId: EV_A }), deadOp({ eventId: EV_B, userId: U2 })]);

    expect(await listDeadMemberOps(EV_A)).toHaveLength(1);
    expect(await listDeadMemberOps()).toHaveLength(2);
  });

  test('ciclo completo: encolar -> fallo permanente -> reintentar -> aplicar', async () => {
    // 1. Un cambio de rol queda en la cola activa.
    await saveMemberOps([op({ userId: U1, queuedAt: NOW - 1000 })]);

    // 2. El servidor lo rechaza con 403: pasa a cuarentena con su motivo.
    const first = await flushMemberOps(await loadMemberOps(), {
      upsert: async () => {},
      setRole: async () => {
        throw Object.assign(new Error('permission denied'), { status: 403 });
      },
      remove: async () => {},
    });
    await saveMemberOps(first.remaining);
    await saveDeadMemberOps(mergeDeadMemberOps(await loadDeadMemberOps(), first.dead));

    const dead = await listDeadMemberOps(EV_A);
    expect(dead).toHaveLength(1);
    expect(describeMemberOpReason(dead[0].reason)).toBe('Sin permiso (RLS)');

    // 3. El organizador reintenta y ahora el servidor lo acepta.
    await requeueDeadMemberOpsPersistent([memberOpKey(dead[0])], NOW);
    const applied: string[] = [];
    const second = await flushMemberOps(await loadMemberOps(), {
      upsert: async () => {},
      setRole: async (_e, userId) => {
        applied.push(userId);
      },
      remove: async () => {},
    });

    expect(second.applied).toBe(1);
    expect(applied).toEqual([U1]);
    // 4. Nada queda pendiente ni en cuarentena.
    expect(await listDeadMemberOps(EV_A)).toEqual([]);
  });

  test('reintentar y volver a fallar no duplica la fila en cuarentena', async () => {
    await saveDeadMemberOps([deadOp({ userId: U1, queuedAt: NOW - 5000 })]);

    for (let i = 0; i < 3; i++) {
      await requeueDeadMemberOpsPersistent(undefined, NOW + i);
      const summary = await flushMemberOps(await loadMemberOps(), {
        upsert: async () => {},
        setRole: async () => {
          throw Object.assign(new Error('permission denied'), { status: 403 });
        },
        remove: async () => {},
      });
      await saveMemberOps(summary.remaining);
      await saveDeadMemberOps(mergeDeadMemberOps(await loadDeadMemberOps(), summary.dead));
    }

    expect(await listDeadMemberOps(EV_A)).toHaveLength(1);
  });
});
