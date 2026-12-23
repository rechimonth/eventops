import fs from 'fs';
import path from 'path';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { LogoutDrainReport } from '../src/auth/logoutReport';
import {
  collectUnsyncedWork,
  decideLogout,
  signOutWithGuard,
  summarizeUnsynced,
  type LogoutDeps,
  type UnsyncedInput,
} from '../src/auth/logoutGuard';
import {
  RETRY_DEAD_KEY,
  enqueueFailed,
} from '../src/sync/RetryQueue';
import {
  enqueueMemberOpPersistent,
  saveDeadMemberOps,
} from '../src/lib/membersOutbox';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 45: cerrar sesión con cambios sin subir no puede ser silencioso.

describe('summarizeUnsynced', () => {
  test('sin trabajo pendiente no pide confirmación', () => {
    const s = summarizeUnsynced({});
    expect(s.total).toBe(0);
    expect(s.hasUnsynced).toBe(false);
    expect(s.lines).toEqual([]);
  });

  test('normaliza negativos, NaN y valores no numéricos a cero', () => {
    const s = summarizeUnsynced({
      retryQueue: -3,
      deadLetters: Number.NaN,
      memberOps: '4' as unknown as number,
      memberDead: 2.9,
    });
    expect(s.counts).toEqual({ retryQueue: 0, deadLetters: 0, memberOps: 0, memberDead: 2 });
  });

  test('separa pendientes activos de cuarentena', () => {
    const s = summarizeUnsynced({ retryQueue: 2, memberOps: 1, deadLetters: 3, memberDead: 1 });
    expect(s.pending).toBe(3);
    expect(s.quarantined).toBe(4);
    expect(s.total).toBe(7);
    expect(s.hasUnsynced).toBe(true);
  });

  test('usa singular y plural correctamente en las líneas', () => {
    const uno = summarizeUnsynced({ retryQueue: 1, memberOps: 1, deadLetters: 1, memberDead: 1 });
    expect(uno.lines).toEqual([
      '1 cambio sin enviar (cola de reintentos)',
      '1 operación de colaboradores sin enviar',
      '1 cambio en cuarentena (revisar o descartar)',
      '1 operación de colaboradores en cuarentena',
    ]);
    const varios = summarizeUnsynced({ retryQueue: 2, memberOps: 2, deadLetters: 2, memberDead: 2 });
    expect(varios.lines[0]).toBe('2 cambios sin enviar (cola de reintentos)');
    expect(varios.lines[1]).toBe('2 operaciones de colaboradores sin enviar');
  });

  test('omite grupos vacíos sin inventar trabajo', () => {
    const s = summarizeUnsynced({ memberOps: 1 });
    expect(s.lines).toEqual(['1 operación de colaboradores sin enviar']);
  });

  test('una lectura fallida obliga a confirmar aunque no haya conteos', () => {
    const s = summarizeUnsynced({ readFailed: true });
    expect(s.hasUnsynced).toBe(true);
    expect(s.readFailed).toBe(true);
    expect(s.lines).toEqual([
      'No se pudo verificar la cola local; confirmá que querés salir.',
    ]);
  });
});

describe('decideLogout', () => {
  const clean = summarizeUnsynced({});
  const dirty = summarizeUnsynced({ retryQueue: 1 });

  test.each([
    [clean, false, 'proceed'],
    [clean, true, 'proceed'],
    [dirty, false, 'warn'],
    [dirty, true, 'proceed'],
  ] as const)('decideLogout(%p, %p) = %p', (summary, confirmed, expected) => {
    expect(decideLogout(summary, confirmed)).toBe(expected);
  });
});

describe('signOutWithGuard', () => {
  function deps(input: UnsyncedInput, signOut = jest.fn(async () => ({}))): LogoutDeps & {
    signOut: jest.Mock;
  } {
    return { collect: async () => input, signOut };
  }

  test('sin pendientes cierra sesión directo', async () => {
    const d = deps({});
    const out = await signOutWithGuard(d);
    expect(out.status).toBe('signed-out');
    expect(d.signOut).toHaveBeenCalledTimes(1);
  });

  test('con pendientes y sin confirmar NO llama a signOut', async () => {
    const d = deps({ retryQueue: 2, memberOps: 1 });
    const out = await signOutWithGuard(d);
    expect(out.status).toBe('blocked');
    if (out.status === 'blocked') {
      expect(out.summary.total).toBe(3);
      expect(out.summary.lines).toHaveLength(2);
    }
    expect(d.signOut).not.toHaveBeenCalled();
  });

  test('con pendientes y confirmado cierra sesión', async () => {
    const d = deps({ deadLetters: 1 });
    const out = await signOutWithGuard(d, { confirmed: true });
    expect(out.status).toBe('signed-out');
    expect(d.signOut).toHaveBeenCalledTimes(1);
  });

  test('una lectura fallida bloquea hasta confirmar', async () => {
    const d = deps({ readFailed: true });
    const blocked = await signOutWithGuard(d);
    expect(blocked.status).toBe('blocked');
    expect(d.signOut).not.toHaveBeenCalled();

    const confirmed = await signOutWithGuard(d, { confirmed: true });
    expect(confirmed.status).toBe('signed-out');
  });

  test('un throw de signOut se reporta, no se traga', async () => {
    const d = deps({}, jest.fn(async () => {
      throw new Error('network down');
    }));
    const out = await signOutWithGuard(d);
    expect(out.status).toBe('sign-out-failed');
    if (out.status === 'sign-out-failed') {
      expect((out.error as Error).message).toBe('network down');
    }
  });

  test('un { error } de supabase se reporta como fallo', async () => {
    const d = deps({}, jest.fn(async () => ({ error: { message: 'boom' } })));
    const out = await signOutWithGuard(d);
    expect(out.status).toBe('sign-out-failed');
    if (out.status === 'sign-out-failed') {
      expect(out.error).toEqual({ message: 'boom' });
    }
  });
});

describe('signOutWithGuard — drenaje final (HITO 46)', () => {
  test('sin pendientes no intenta drenar', async () => {
    const flush = jest.fn(async () => {});
    const signOut = jest.fn(async () => ({}));
    const out = await signOutWithGuard({ collect: async () => ({}), signOut, flush });
    expect(out.status).toBe('signed-out');
    expect(flush).not.toHaveBeenCalled();
  });

  test('con pendientes drena y, si queda limpio, no pide confirmación', async () => {
    let calls = 0;
    const collect = async () => (++calls === 1 ? { retryQueue: 2 } : {});
    const flush = jest.fn(async () => {});
    const signOut = jest.fn(async () => ({}));
    const out = await signOutWithGuard({ collect, signOut, flush });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(out.status).toBe('signed-out');
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  test('si el drenaje falla, vuelve a pedir confirmación', async () => {
    const flush = jest.fn(async () => {
      throw new Error('offline');
    });
    const signOut = jest.fn(async () => ({}));
    const out = await signOutWithGuard({
      collect: async () => ({ retryQueue: 1 }),
      signOut,
      flush,
    });
    expect(out.status).toBe('blocked');
    expect(signOut).not.toHaveBeenCalled();
  });

  test('un drenaje colgado no secuestra el logout', async () => {
    const flush = jest.fn(() => new Promise<void>(() => {}));
    const signOut = jest.fn(async () => ({}));
    const started = Date.now();
    const out = await signOutWithGuard(
      { collect: async () => ({ retryQueue: 1 }), signOut, flush },
      { flushTimeoutMs: 10 },
    );
    expect(out.status).toBe('blocked');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(signOut).not.toHaveBeenCalled();
  });

  test('la cuarentena sola no se drena (requiere decisión manual)', async () => {
    const flush = jest.fn(async () => {});
    const signOut = jest.fn(async () => ({}));
    const out = await signOutWithGuard({
      collect: async () => ({ deadLetters: 1 }),
      signOut,
      flush,
    });
    expect(flush).not.toHaveBeenCalled();
    expect(out.status).toBe('blocked');
  });

  test('una lectura fallida intenta drenar; si se recupera, sale sin aviso', async () => {
    let calls = 0;
    const collect = async () => (++calls === 1 ? { readFailed: true } : {});
    const flush = jest.fn(async () => {});
    const out = await signOutWithGuard({ collect, signOut: async () => ({}), flush });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(out.status).toBe('signed-out');
  });

  test('confirmado, un drenaje fallido no impide salir', async () => {
    const flush = jest.fn(async () => {
      throw new Error('offline');
    });
    const signOut = jest.fn(async () => ({}));
    const out = await signOutWithGuard(
      { collect: async () => ({ retryQueue: 1 }), signOut, flush },
      { confirmed: true },
    );
    expect(out.status).toBe('signed-out');
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});

describe('signOutWithGuard — reporte del drenaje (HITO 48)', () => {
  test('un drenaje que vacía la cola deja un reporte ok para la próxima pantalla', async () => {
    let calls = 0;
    const collect = async () => (++calls === 1 ? { retryQueue: 2 } : {});
    const onDrainReport = jest.fn(async (_report: LogoutDrainReport) => {});
    const out = await signOutWithGuard({
      collect,
      flush: async () => {},
      signOut: async () => ({}),
      onDrainReport,
    });

    expect(out.status).toBe('signed-out');
    expect(onDrainReport).toHaveBeenCalledTimes(1);
    const report = onDrainReport.mock.calls[0][0];
    expect(report.tone).toBe('ok');
    expect(report.emptied).toBe(true);
    expect(report.pendingBefore).toBe(2);
    if (out.status === 'signed-out') expect(out.report).toEqual(report);
  });

  test('si queda trabajo y el usuario confirma, el reporte es de advertencia', async () => {
    const onDrainReport = jest.fn(async (_report: LogoutDrainReport) => {});
    const out = await signOutWithGuard(
      {
        collect: async () => ({ retryQueue: 1 }),
        flush: async () => {
          throw new Error('offline');
        },
        signOut: async () => ({}),
        onDrainReport,
      },
      { confirmed: true },
    );
    expect(out.status).toBe('signed-out');
    const report = onDrainReport.mock.calls[0][0];
    expect(report.tone).toBe('warn');
    expect(report.pendingAfter).toBe(1);
  });

  test('un cierre cancelado no deja un aviso engañoso', async () => {
    const onDrainReport = jest.fn(async () => {});
    const out = await signOutWithGuard({
      collect: async () => ({ retryQueue: 1 }),
      flush: async () => {
        throw new Error('offline');
      },
      signOut: async () => ({}),
      onDrainReport,
    });
    expect(out.status).toBe('blocked');
    expect(onDrainReport).not.toHaveBeenCalled();
  });

  test('sin pendientes no hay reporte que publicar', async () => {
    const onDrainReport = jest.fn(async () => {});
    const out = await signOutWithGuard({
      collect: async () => ({}),
      flush: jest.fn(async () => {}),
      signOut: async () => ({}),
      onDrainReport,
    });
    expect(out.status).toBe('signed-out');
    expect(onDrainReport).not.toHaveBeenCalled();
  });

  test('un signOut fallido no publica el reporte (la sesión sigue abierta)', async () => {
    let calls = 0;
    const onDrainReport = jest.fn(async () => {});
    const out = await signOutWithGuard({
      collect: async () => (++calls === 1 ? { retryQueue: 1 } : {}),
      flush: async () => {},
      signOut: async () => ({ error: { message: 'boom' } }),
      onDrainReport,
    });
    expect(out.status).toBe('sign-out-failed');
    expect(onDrainReport).not.toHaveBeenCalled();
  });

  test('un fallo al persistir el aviso no impide la salida', async () => {
    let calls = 0;
    const out = await signOutWithGuard({
      collect: async () => (++calls === 1 ? { retryQueue: 1 } : {}),
      flush: async () => {},
      signOut: async () => ({}),
      onDrainReport: async () => {
        throw new Error('storage lleno');
      },
    });
    expect(out.status).toBe('signed-out');
  });
});

describe('collectUnsyncedWork (AsyncStorage real del mock oficial)', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  test('lee la cola de reintentos y el outbox de colaboradores', async () => {
    await enqueueFailed({
      id: 'r1',
      table: 'guests',
      op: 'upsert',
      payload: { id: 'g1' },
      attempts: 0,
      nextRetryAt: 0,
      queuedAt: 1,
    });
    await enqueueFailed({
      id: 'r2',
      table: 'events',
      op: 'soft-delete',
      payload: { id: 'e1' },
      attempts: 0,
      nextRetryAt: 0,
      queuedAt: 2,
    });
    await enqueueMemberOpPersistent(
      { eventId: 'e1', userId: 'u1', kind: 'role', role: 'staff', queuedAt: 3 },
      3,
    );

    const input = await collectUnsyncedWork();
    expect(input.retryQueue).toBe(2);
    expect(input.memberOps).toBe(1);
    expect(input.deadLetters).toBe(0);
    expect(input.memberDead).toBe(0);
    expect(input.readFailed).toBe(false);

    const summary = summarizeUnsynced(input);
    expect(summary.total).toBe(3);
  });

  test('cuenta la cuarentena de ambas colas', async () => {
    await AsyncStorage.setItem(
      RETRY_DEAD_KEY,
      JSON.stringify([{ id: 'd1', table: 'guests', op: 'upsert', payload: {}, attempts: 5, nextRetryAt: 0 }]),
    );
    await saveDeadMemberOps([
      { eventId: 'e1', userId: 'u1', kind: 'role', role: 'staff', queuedAt: 1 },
    ]);

    const input = await collectUnsyncedWork();
    expect(input.deadLetters).toBe(1);
    expect(input.memberDead).toBe(1);
    expect(input.retryQueue).toBe(0);
    expect(input.memberOps).toBe(0);
  });

  test('un lector que falla marca readFailed en vez de asumir vacío', async () => {
    const input = await collectUnsyncedWork({
      retryQueue: async () => {
        throw new Error('storage unavailable');
      },
      deadLetters: async () => 0,
      memberOps: async () => 2,
      deadMemberOps: async () => [],
    });

    expect(input.readFailed).toBe(true);
    // Las fuentes que sí respondieron se conservan: no se descarta trabajo real.
    expect(input.memberOps).toBe(2);
    expect(summarizeUnsynced(input).hasUnsynced).toBe(true);
  });
});

describe('cableado en la UI', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  test('el guard es la única vía de signOut en la app', () => {
    const guard = read('src/auth/logoutGuard.ts');
    expect(guard).toMatch(/supabase\.auth\.signOut\(\)/);

    const component = read('src/auth/LogoutButton.tsx');
    expect(component).toMatch(/signOutWithGuard/);
    expect(component).not.toMatch(/\.signOut\(/);
  });

  test('el componente pide confirmación explícita en ambos caminos', () => {
    const src = read('src/auth/LogoutButton.tsx');
    expect(src).toMatch(/run\(false\)/);
    expect(src).toMatch(/run\(true\)/);
    expect(src).toMatch(/Cerrar sesión igual/);
    expect(src).toMatch(/Cancelar/);
  });

  test('el dashboard renderiza LogoutButton', () => {
    const src = read('app/(organizer)/dashboard.tsx');
    expect(src).toMatch(/import \{ LogoutButton \}/);
    expect(src).toMatch(/<LogoutButton \/>/);
  });

  test('el cableado real intenta un drenaje final antes de decidir', () => {
    const guard = read('src/auth/logoutGuard.ts');
    expect(guard).toMatch(/flush:\s*async/);
    expect(guard).toMatch(/finalFlush/);
    const flush = read('src/sync/finalFlush.ts');
    expect(flush).toMatch(/flushMembersOutbox/);
    expect(flush).toMatch(/syncNow/);
  });
});
