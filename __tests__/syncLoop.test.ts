import { createSyncLoop, type SyncLoopDeps, type SyncLoopState } from '../src/sync/syncLoop';

// HITO 26: el bucle de sync es único por proceso. Varios `SyncSemaphore`
// montados a la vez no deben abrir dos suscripciones a NetInfo, ni dos
// temporizadores, ni dos `synchronize()` concurrentes.

const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
};

function harness(over: Partial<SyncLoopDeps> = {}) {
  const calls: string[] = [];
  const published: SyncLoopState[] = [];
  let network: ((connected: boolean) => void) | null = null;
  let appState: ((active: boolean) => void) | null = null;
  let unwatched = 0;
  let unwatchedApp = 0;

  const deps: SyncLoopDeps = {
    sync: async () => {
      calls.push('sync');
      return { status: 'ok' };
    },
    drain: async () => {
      calls.push('drain');
    },
    counts: async () => {
      calls.push('counts');
      return { pending: 2, dead: 1 };
    },
    publish: (next) => {
      published.push(next);
    },
    watchNetwork: (onChange) => {
      calls.push('watch');
      network = onChange;
      return () => {
        network = null;
        unwatched += 1;
      };
    },
    watchAppState: (onChange) => {
      calls.push('watch-app');
      appState = onChange;
      return () => {
        appState = null;
        unwatchedApp += 1;
      };
    },
    intervalMs: 5,
    ...over,
  };

  return {
    deps,
    calls,
    published,
    emitNetwork: (connected: boolean) => network?.(connected),
    emitAppState: (active: boolean) => appState?.(active),
    unwatched: () => unwatched,
    unwatchedApp: () => unwatchedApp,
  };
}

describe('bucle de sincronización único (HITO 26)', () => {
  test('varios suscriptores comparten una sola suscripción de red', async () => {
    const h = harness();
    const loop = createSyncLoop(h.deps);

    const releaseA = loop.acquire();
    const releaseB = loop.acquire();
    await flush();

    expect(loop.subscriberCount()).toBe(2);
    expect(h.calls.filter((c) => c === 'watch')).toHaveLength(1);

    releaseA();
    releaseB();
  });

  test('una reconexión repetida dispara un solo ciclo', async () => {
    const h = harness();
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.calls.length = 0;

    // NetInfo puede emitir varios eventos seguidos al recuperar la red.
    h.emitNetwork(true);
    h.emitNetwork(true);
    h.emitNetwork(true);
    await flush();

    expect(h.calls.filter((c) => c === 'sync')).toHaveLength(1);
    release();
  });

  test('el drenaje corre antes del sync y el ciclo publica estado y conteos', async () => {
    const h = harness();
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.calls.length = 0;
    h.published.length = 0;

    h.emitNetwork(true);
    await flush();

    expect(h.calls.indexOf('drain')).toBeGreaterThanOrEqual(0);
    expect(h.calls.indexOf('drain')).toBeLessThan(h.calls.indexOf('sync'));
    expect(h.published[0]).toEqual({ state: 'syncing', message: null });
    expect(h.published[h.published.length - 1]).toEqual({ pending: 2, dead: 1 });
    expect(h.published.some((p) => p.state === 'ok' && p.message === null)).toBe(true);
    release();
  });

  test('sin conexión publica offline y no sincroniza', async () => {
    const h = harness();
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.calls.length = 0;

    h.emitNetwork(false);
    await flush();

    expect(h.calls).not.toContain('sync');
    expect(h.published.some((p) => p.state === 'offline')).toBe(true);
    release();
  });

  test('un fallo de sync se publica con su causa y no rechaza', async () => {
    const h = harness({
      sync: async () => ({
        status: 'forbidden',
        failure: {
          kind: 'forbidden',
          message: 'RLS denegó la escritura',
          code: '42501',
          retriable: false,
        },
      }),
    });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.published.length = 0;

    h.emitNetwork(true);
    await flush();

    expect(h.published).toContainEqual({ state: 'forbidden', message: 'RLS denegó la escritura' });
    release();
  });

  test('un sync que lanza se reporta como error', async () => {
    const h = harness({
      sync: async () => {
        throw new Error('sin sesión');
      },
    });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.published.length = 0;

    await loop.syncNow();

    expect(h.published).toContainEqual({ state: 'error', message: 'sin sesión' });
    release();
  });

  test('el temporizador drena sin sincronizar', async () => {
    const h = harness();
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.calls.length = 0;

    await new Promise((r) => setTimeout(r, 30));

    expect(h.calls.filter((c) => c === 'drain').length).toBeGreaterThanOrEqual(2);
    expect(h.calls).not.toContain('sync');
    release();
  });

  test('la última liberación apaga la red y el temporizador', async () => {
    const h = harness();
    const loop = createSyncLoop(h.deps);
    const releaseA = loop.acquire();
    const releaseB = loop.acquire();
    await flush();

    releaseA();
    expect(h.unwatched()).toBe(0);
    releaseB();
    expect(h.unwatched()).toBe(1);
    expect(loop.subscriberCount()).toBe(0);

    await flush();
    h.calls.length = 0;
    await new Promise((r) => setTimeout(r, 30));
    expect(h.calls).toHaveLength(0);
  });

  test('liberar dos veces no deja el contador en negativo', async () => {
    const h = harness();
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();

    release();
    release();

    expect(loop.subscriberCount()).toBe(0);
    expect(h.unwatched()).toBe(1);
  });

  test('syncNow concurrente se deduplica', async () => {
    let syncCalls = 0;
    const h = harness({
      sync: async () => {
        syncCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return { status: 'ok' };
      },
    });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.calls.length = 0;

    await Promise.all([loop.syncNow(), loop.syncNow()]);

    expect(syncCalls).toBe(1);
    release();
  });

  // HITO 27: reintentar la cuarentena necesita drenar ya, sin pull completo.
  test('drainNow drena y refresca conteos sin sincronizar', async () => {
    const h = harness();
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.calls.length = 0;
    h.published.length = 0;

    await loop.drainNow();

    expect(h.calls.filter((c) => c === 'drain')).toHaveLength(1);
    expect(h.calls).not.toContain('sync');
    expect(h.published).toContainEqual({ pending: 2, dead: 1 });
    release();
  });

  test('drainNow concurrente se deduplica con el temporizador', async () => {
    let drainCalls = 0;
    const h = harness({
      drain: async () => {
        drainCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
      },
      intervalMs: 60_000,
    });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    // Espera a que termine el drenaje de arranque antes de contar.
    await new Promise((r) => setTimeout(r, 30));
    drainCalls = 0;

    await Promise.all([loop.drainNow(), loop.drainNow()]);

    expect(drainCalls).toBe(1);
    release();
  });
});

// HITO 39: una sesión que sigue online debe recibir cambios de otros
// dispositivos sin depender de que la red se caiga y vuelva.
describe('pull periódico y al volver a primer plano (HITO 39)', () => {
  test('el temporizador de pull completa un ciclo sin reconexión', async () => {
    const h = harness({ syncIntervalMs: 5, intervalMs: 60_000 });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.calls.length = 0;

    await new Promise((r) => setTimeout(r, 30));

    expect(h.calls.filter((c) => c === 'sync').length).toBeGreaterThanOrEqual(1);
    // El ciclo completo drena antes de sincronizar.
    expect(h.calls.indexOf('drain')).toBeGreaterThanOrEqual(0);
    expect(h.calls.indexOf('drain')).toBeLessThan(h.calls.indexOf('sync'));
    release();
  });

  test('volver a primer plano sincroniza sin esperar al temporizador', async () => {
    const h = harness({ syncIntervalMs: 60_000, intervalMs: 60_000 });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.calls.length = 0;

    h.emitAppState(true);
    await flush();

    expect(h.calls.filter((c) => c === 'sync')).toHaveLength(1);
    release();
  });

  test('sin red no hay pull periódico ni al volver a primer plano', async () => {
    const h = harness({ syncIntervalMs: 5, intervalMs: 60_000 });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    h.emitNetwork(false);
    await flush();
    h.calls.length = 0;

    h.emitAppState(true);
    await new Promise((r) => setTimeout(r, 30));

    expect(h.calls).not.toContain('sync');
    release();
  });

  test('la última liberación apaga el pull y AppState', async () => {
    const h = harness({ syncIntervalMs: 5, intervalMs: 60_000 });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();

    release();
    expect(h.unwatchedApp()).toBe(1);

    h.calls.length = 0;
    h.emitAppState(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.calls).toHaveLength(0);
  });
});


describe('pausa del bucle para backup/restauración local', () => {
  test('pause detiene timers y watchers, y bloquea ciclos manuales hasta resume', async () => {
    const h = harness({ syncIntervalMs: 5, intervalMs: 5 });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    await flush();
    await loop.pause();

    const stoppedCalls = h.calls.length;
    await loop.syncNow();
    await loop.drainNow();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(h.calls).toHaveLength(stoppedCalls);
    expect(h.unwatched()).toBe(1);
    expect(h.unwatchedApp()).toBe(1);

    loop.resume();
    await flush();
    expect(h.calls.filter((call) => call === 'watch')).toHaveLength(2);
    // El ciclo completo se dispara cuando NetInfo confirma conectividad.
    h.emitNetwork(true);
    await flush();
    expect(h.calls.filter((call) => call === 'sync').length).toBeGreaterThanOrEqual(1);
    release();
  });

  test('pause espera a que finalice un ciclo ya iniciado', async () => {
    let finishSync!: () => void;
    let entered = false;
    const h = harness({
      sync: async () => {
        entered = true;
        await new Promise<void>((resolve) => { finishSync = resolve; });
        return { status: 'ok' };
      },
      intervalMs: 60_000,
      syncIntervalMs: 60_000,
    });
    const loop = createSyncLoop(h.deps);
    const release = loop.acquire();
    // El bucle drena al arrancar; un evento online inicia el pull completo.
    await flush();
    h.emitNetwork(true);
    await flush(2);
    expect(entered).toBe(true);

    let paused = false;
    const pausing = loop.pause().then(() => { paused = true; });
    await Promise.resolve();
    expect(paused).toBe(false);
    finishSync();
    await pausing;
    expect(paused).toBe(true);
    release();
  });
});
