jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

import * as fs from 'fs';
import * as path from 'path';
import {
  BACKGROUND_PULL_LAST_RUN_KEY,
  BACKGROUND_PULL_MIN_INTERVAL_SEC,
  BACKGROUND_PULL_TASK,
  createBackgroundPullRunner,
  decideBackgroundPull,
  isBackgroundPullRegistered,
  registerBackgroundPull,
  resetBackgroundPullRegistrationForTests,
  type BackgroundPullContext,
  type BackgroundPullDeps,
  type NativeBackgroundModules,
} from '../src/sync/backgroundPull';

const ROOT = path.resolve(__dirname, '..');

const context = (overrides: Partial<BackgroundPullContext> = {}): BackgroundPullContext => ({
  hasSession: true,
  online: true,
  nowMs: 1_000_000,
  lastRunMs: null,
  minIntervalMs: 60_000,
  running: false,
  ...overrides,
});

describe('decisión de background pull (HITO 51)', () => {
  test('ejecuta cuando hay sesión, red y cadencia cumplida', () => {
    expect(decideBackgroundPull(context())).toEqual({ run: true, reason: 'due' });
  });

  test('no ejecuta sin sesión', () => {
    expect(decideBackgroundPull(context({ hasSession: false }))).toEqual({ run: false, reason: 'no-session' });
  });

  test('no ejecuta si ya hay una corrida en vuelo', () => {
    expect(decideBackgroundPull(context({ running: true }))).toEqual({ run: false, reason: 'already-running' });
  });

  test('no ejecuta si todavía no se cumplió el intervalo mínimo', () => {
    expect(decideBackgroundPull(context({ lastRunMs: 1_000_000 - 59_999 }))).toEqual({ run: false, reason: 'too-soon' });
  });

  test('el límite del intervalo es inclusivo (exactamente minInterval ejecuta)', () => {
    expect(decideBackgroundPull(context({ lastRunMs: 1_000_000 - 60_000 }))).toEqual({ run: true, reason: 'due' });
  });

  test('no ejecuta sin red', () => {
    expect(decideBackgroundPull(context({ online: false }))).toEqual({ run: false, reason: 'offline' });
  });

  test('la concurrencia tiene prioridad sobre el resto', () => {
    expect(decideBackgroundPull(context({ running: true, hasSession: false }))).toEqual({
      run: false,
      reason: 'already-running',
    });
  });
});

interface FakeCalls {
  sync: number;
  saved: number[];
}

function fakeDeps(overrides: Partial<BackgroundPullDeps> = {}): { deps: BackgroundPullDeps; calls: FakeCalls } {
  const calls: FakeCalls = { sync: 0, saved: [] };
  const deps: BackgroundPullDeps = {
    now: () => 1_000_000,
    hasSession: async () => true,
    isOnline: async () => true,
    loadLastRunMs: async () => null,
    saveLastRunMs: async (ms) => {
      calls.saved.push(ms);
    },
    sync: async () => {
      calls.sync += 1;
      return { status: 'ok' };
    },
    minIntervalMs: 60_000,
    ...overrides,
  };
  return { deps, calls };
}

describe('runner de background pull (HITO 51)', () => {
  test('sincroniza y guarda la última corrida cuando el sync fue ok', async () => {
    const { deps, calls } = fakeDeps();
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome).toEqual({ ran: true, reason: 'due', status: 'ok' });
    expect(calls.sync).toBe(1);
    expect(calls.saved).toEqual([1_000_000]);
  });

  test('no sincroniza ni guarda sin sesión', async () => {
    const { deps, calls } = fakeDeps({ hasSession: async () => false });
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome).toEqual({ ran: false, reason: 'no-session' });
    expect(calls.sync).toBe(0);
    expect(calls.saved).toEqual([]);
  });

  test('respeta la cadencia usando la última corrida persistida', async () => {
    const { deps, calls } = fakeDeps({ loadLastRunMs: async () => 1_000_000 - 1_000 });
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome).toEqual({ ran: false, reason: 'too-soon' });
    expect(calls.sync).toBe(0);
  });

  test('no sincroniza sin red', async () => {
    const { deps, calls } = fakeDeps({ isOnline: async () => false });
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome).toEqual({ ran: false, reason: 'offline' });
    expect(calls.sync).toBe(0);
  });

  test('un sync fallido NO marca la corrida: la próxima ventana reintenta', async () => {
    const { deps, calls } = fakeDeps({ sync: async () => ({ status: 'offline' }) });
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome).toEqual({ ran: true, reason: 'due', status: 'offline' });
    expect(calls.saved).toEqual([]);
  });

  test('si sync lanza, devuelve error sin propagar la excepción', async () => {
    const { deps } = fakeDeps({
      sync: async () => {
        throw new Error('boom');
      },
    });
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome.ran).toBe(true);
    expect(outcome.reason).toBe('error');
    expect(outcome.message).toBe('boom');
  });

  test('una lectura de sesión fallida se trata como sin sesión (no rompe)', async () => {
    const { deps, calls } = fakeDeps({
      hasSession: async () => {
        throw new Error('storage roto');
      },
    });
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome).toEqual({ ran: false, reason: 'no-session' });
    expect(calls.sync).toBe(0);
  });

  test('si no se puede leer la última corrida, se asume vencida', async () => {
    const { deps, calls } = fakeDeps({
      loadLastRunMs: async () => {
        throw new Error('lectura fallida');
      },
    });
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome.reason).toBe('due');
    expect(calls.sync).toBe(1);
  });

  test('un fallo al persistir la última corrida no invalida el sync', async () => {
    const { deps } = fakeDeps({
      saveLastRunMs: async () => {
        throw new Error('disco lleno');
      },
    });
    const outcome = await createBackgroundPullRunner(deps).run();

    expect(outcome).toEqual({ ran: true, reason: 'due', status: 'ok' });
  });

  test('dos invocaciones concurrentes no duplican el sync', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps, calls } = fakeDeps({
      sync: async () => {
        calls.sync += 1;
        await gate;
        return { status: 'ok' };
      },
    });
    const runner = createBackgroundPullRunner(deps);

    const first = runner.run();
    const second = runner.run();
    const concurrent = await second;
    release();
    const finished = await first;

    expect(concurrent).toEqual({ ran: false, reason: 'already-running' });
    expect(finished.ran).toBe(true);
    expect(calls.sync).toBe(1);
  });
});

function fakeNative() {
  const state: {
    defined: string[];
    registered: Array<[string, unknown]>;
    executor?: (body: { data?: unknown; error?: unknown }) => Promise<void>;
  } = { defined: [], registered: [] };

  const native: NativeBackgroundModules = {
    taskManager: {
      defineTask: (name, executor) => {
        state.defined.push(name);
        state.executor = executor;
      },
    },
    backgroundFetch: {
      registerTaskAsync: async (name, options) => {
        state.registered.push([name, options]);
      },
    },
  };
  return { native, state };
}

describe('registro de la tarea de background fetch (HITO 51)', () => {
  beforeEach(() => resetBackgroundPullRegistrationForTests());

  test('define y registra la tarea con el intervalo y opciones esperadas', async () => {
    const { native, state } = fakeNative();
    const run = jest.fn(async () => ({ ran: true, reason: 'due' as const }));

    const result = await registerBackgroundPull({ native, runner: { run } });

    expect(result).toEqual({ registered: true });
    expect(isBackgroundPullRegistered()).toBe(true);
    expect(state.defined).toEqual([BACKGROUND_PULL_TASK]);
    expect(state.registered).toHaveLength(1);
    expect(state.registered[0][0]).toBe(BACKGROUND_PULL_TASK);
    expect(state.registered[0][1]).toMatchObject({
      minimumInterval: BACKGROUND_PULL_MIN_INTERVAL_SEC,
      stopOnTerminate: false,
      startOnBoot: true,
    });

    await state.executor?.({});
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('sin módulos nativos no registra y no lanza', async () => {
    const result = await registerBackgroundPull({ native: null });
    expect(result).toEqual({ registered: false, reason: 'unavailable' });
    expect(isBackgroundPullRegistered()).toBe(false);
  });

  test('es idempotente: un segundo registro no vuelve a registrar', async () => {
    const first = fakeNative();
    await registerBackgroundPull({ native: first.native, runner: { run: async () => ({ ran: false, reason: 'no-session' }) } });

    const second = fakeNative();
    const result = await registerBackgroundPull({ native: second.native });

    expect(result).toEqual({ registered: false, reason: 'already-registered' });
    expect(second.state.registered).toHaveLength(0);
  });

  test('si el registro nativo falla, devuelve error y no queda registrado', async () => {
    const native: NativeBackgroundModules = {
      taskManager: { defineTask: () => undefined },
      backgroundFetch: {
        registerTaskAsync: async () => {
          throw new Error('OS rechazó la tarea');
        },
      },
    };

    const result = await registerBackgroundPull({ native });
    expect(result).toEqual({ registered: false, reason: 'error', message: 'OS rechazó la tarea' });
    expect(isBackgroundPullRegistered()).toBe(false);
  });

  test('el executor nunca rechaza aunque el runner falle', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { native, state } = fakeNative();
    await registerBackgroundPull({
      native,
      runner: {
        run: async () => {
          throw new Error('runner roto');
        },
      },
    });

    await expect(state.executor?.({})).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('contrato estático del cableado (HITO 51)', () => {
  test('la clave de última corrida está bajo el prefijo de la app', () => {
    expect(BACKGROUND_PULL_LAST_RUN_KEY.startsWith('@eventops/')).toBe(true);
  });

  test('el layout registra la tarea y respeta el modo mocks', () => {
    const layout = fs.readFileSync(path.join(ROOT, 'app', '_layout.tsx'), 'utf8');
    expect(layout).toContain('registerBackgroundPull');
    expect(layout).toContain('isMockMode');
  });

  test('las dependencias nativas están declaradas', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.dependencies['expo-background-fetch']).toBeDefined();
    expect(pkg.dependencies['expo-task-manager']).toBeDefined();
  });

  test('app.json habilita fetch en iOS y arranque en boot en Android', () => {
    const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
    expect(appJson.expo.ios.infoPlist.UIBackgroundModes).toContain('fetch');
    expect(appJson.expo.android.permissions).toContain('RECEIVE_BOOT_COMPLETED');
  });
});
