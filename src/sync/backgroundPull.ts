import AsyncStorage from '@react-native-async-storage/async-storage';

// HITO 51: pull en segundo plano real.
//
// Hasta el HITO 39 el pull periódico y el "al volver a primer plano" vivían
// dentro del proceso React: si el usuario cerraba la app, no había ninguna
// sincronización hasta que la reabría. Aquí se registra una tarea de
// `expo-background-fetch` que despierta el bundle en modo headless y ejecuta un
// `fullSync()`.
//
// Límites honestos: el SO decide cuándo (y si) ejecuta la tarea; `minimumInterval`
// es un mínimo, no una promesa. Por eso el runner es idempotente, respeta la
// sesión y no marca "última corrida" cuando el sync falla, para reintentar en la
// próxima ventana. Toda la decisión es lógica pura y testeable; la parte nativa
// se inyecta para poder probar el contrato sin dispositivo.

export const BACKGROUND_PULL_TASK = 'eventops-background-pull';

// Expo iOS exige ≥15 min; Android puede más seguido, pero se unifica para no
// gastar batería/datos de forma distinta por plataforma.
export const BACKGROUND_PULL_MIN_INTERVAL_SEC = 15 * 60;

export const BACKGROUND_PULL_LAST_RUN_KEY = '@eventops/background-pull/last-run';

export type BackgroundPullSkipReason = 'no-session' | 'too-soon' | 'offline' | 'already-running';
export type BackgroundPullReason = 'due' | BackgroundPullSkipReason | 'error';

export interface BackgroundPullContext {
  hasSession: boolean;
  online: boolean;
  nowMs: number;
  lastRunMs: number | null;
  minIntervalMs: number;
  running: boolean;
}

export interface BackgroundPullDecision {
  run: boolean;
  reason: 'due' | BackgroundPullSkipReason;
}

/**
 * Decide si esta ventana de background fetch debe sincronizar. Orden:
 * concurrencia → sesión → cadencia → red. Nunca lanza.
 */
export function decideBackgroundPull(context: BackgroundPullContext): BackgroundPullDecision {
  if (context.running) return { run: false, reason: 'already-running' };
  if (!context.hasSession) return { run: false, reason: 'no-session' };
  if (context.lastRunMs !== null && context.nowMs - context.lastRunMs < context.minIntervalMs) {
    return { run: false, reason: 'too-soon' };
  }
  if (!context.online) return { run: false, reason: 'offline' };
  return { run: true, reason: 'due' };
}

export interface BackgroundPullResult {
  ran: boolean;
  reason: BackgroundPullReason;
  status?: string;
  message?: string;
}

export interface BackgroundPullRunner {
  run(): Promise<BackgroundPullResult>;
}

export interface BackgroundPullDeps {
  now(): number;
  hasSession(): Promise<boolean>;
  isOnline(): Promise<boolean>;
  loadLastRunMs(): Promise<number | null>;
  saveLastRunMs(ms: number): Promise<void>;
  sync(): Promise<{ status: string }>;
  minIntervalMs?: number;
}

export function createBackgroundPullRunner(deps: BackgroundPullDeps): BackgroundPullRunner {
  const minIntervalMs = deps.minIntervalMs ?? BACKGROUND_PULL_MIN_INTERVAL_SEC * 1000;
  let running = false;

  return {
    async run(): Promise<BackgroundPullResult> {
      if (running) return { ran: false, reason: 'already-running' };
      running = true;
      try {
        const hasSession = await safe(() => deps.hasSession(), false);
        const lastRunMs = await safe(() => deps.loadLastRunMs(), null);
        // Si NetInfo no responde (arranque headless sin módulo), no se bloquea:
        // el sync fallará como red y se clasificará igual.
        const online = await safe(() => deps.isOnline(), true);

        const decision = decideBackgroundPull({
          hasSession,
          online,
          nowMs: deps.now(),
          lastRunMs,
          minIntervalMs,
          running: false,
        });
        if (!decision.run) return { ran: false, reason: decision.reason };

        let status: string;
        try {
          status = (await deps.sync()).status;
        } catch (error) {
          return { ran: true, reason: 'error', message: errorMessage(error) };
        }

        if (status === 'ok') {
          // Solo una corrida exitosa marca la cadencia. Un fallo debe poder
          // reintentar en la siguiente ventana que conceda el SO.
          await safe(() => deps.saveLastRunMs(deps.now()), undefined);
        }
        return { ran: true, reason: 'due', status };
      } finally {
        running = false;
      }
    },
  };
}

async function safe<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await operation();
  } catch {
    return fallback;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- Registro nativo (inyectable) -------------------------------------------

export interface BackgroundFetchOptions {
  minimumInterval?: number;
  stopOnTerminate?: boolean;
  startOnBoot?: boolean;
}

export interface NativeBackgroundModules {
  taskManager: {
    defineTask(
      taskName: string,
      executor: (body: { data?: unknown; error?: unknown }) => Promise<void>,
    ): void;
  };
  backgroundFetch: {
    registerTaskAsync(taskName: string, options?: BackgroundFetchOptions): Promise<unknown>;
  };
}

export type BackgroundPullRegistration =
  | { registered: true }
  | { registered: false; reason: 'already-registered' | 'unavailable' | 'error'; message?: string };

let registered = false;

/** Requiere los módulos nativos de forma perezosa: web/Jest no deben romperse. */
export function loadNativeBackgroundModules(): NativeBackgroundModules | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const taskManager = require('expo-task-manager');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const backgroundFetch = require('expo-background-fetch');
    if (typeof taskManager?.defineTask !== 'function') return null;
    if (typeof backgroundFetch?.registerTaskAsync !== 'function') return null;
    return { taskManager, backgroundFetch };
  } catch {
    return null;
  }
}

export interface RegisterBackgroundPullOptions {
  native?: NativeBackgroundModules | null;
  runner?: BackgroundPullRunner;
  /** Solo tests: permite re-registrar y reemplazar el runner. */
  force?: boolean;
}

/**
 * Define la tarea y la registra. Idempotente por proceso: llamarla dos veces
 * (varios montajes del layout) no duplica el registro. Nunca lanza.
 */
export async function registerBackgroundPull(
  options: RegisterBackgroundPullOptions = {},
): Promise<BackgroundPullRegistration> {
  if (registered && !options.force) return { registered: false, reason: 'already-registered' };

  const native = options.native !== undefined ? options.native : loadNativeBackgroundModules();
  if (!native) return { registered: false, reason: 'unavailable' };

  const runner = options.runner ?? createDefaultBackgroundPullRunner();

  try {
    native.taskManager.defineTask(BACKGROUND_PULL_TASK, async () => {
      // El executor de TaskManager no debe rechazar: una promesa rechazada en
      // background puede tumbar el arranque headless.
      try {
        await runner.run();
      } catch (error) {
        console.warn('[bg-pull] la tarea falló', errorMessage(error));
      }
    });

    await native.backgroundFetch.registerTaskAsync(BACKGROUND_PULL_TASK, {
      minimumInterval: BACKGROUND_PULL_MIN_INTERVAL_SEC,
      stopOnTerminate: false,
      startOnBoot: true,
    });

    registered = true;
    return { registered: true };
  } catch (error) {
    return { registered: false, reason: 'error', message: errorMessage(error) };
  }
}

export function isBackgroundPullRegistered(): boolean {
  return registered;
}

/** Solo tests. */
export function resetBackgroundPullRegistrationForTests(): void {
  registered = false;
}

/** Cableado real: sesión de Supabase, NetInfo, AsyncStorage y `fullSync`. */
export function createDefaultBackgroundPullRunner(): BackgroundPullRunner {
  return createBackgroundPullRunner({
    now: () => Date.now(),
    hasSession: async () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { supabase } = require('../lib/supabase') as typeof import('../lib/supabase');
      const { data } = await supabase.auth.getSession();
      return Boolean(data.session?.user?.id);
    },
    isOnline: async () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const NetInfo = require('@react-native-community/netinfo').default as typeof import('@react-native-community/netinfo').default;
      const state = await NetInfo.fetch();
      return Boolean(state.isConnected);
    },
    loadLastRunMs: async () => {
      const raw = await AsyncStorage.getItem(BACKGROUND_PULL_LAST_RUN_KEY);
      if (raw === null) return null;
      const value = Number(raw);
      return Number.isFinite(value) ? value : null;
    },
    saveLastRunMs: async (ms) => {
      await AsyncStorage.setItem(BACKGROUND_PULL_LAST_RUN_KEY, String(ms));
    },
    sync: async () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { fullSync } = require('./syncEngine') as typeof import('./syncEngine');
      return fullSync();
    },
  });
}
