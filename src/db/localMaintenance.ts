/**
 * Coordinación de mantenimiento local.
 *
 * Un backup/restore debe observar SQLite y las colas AsyncStorage como una sola
 * operación lógica. Las escrituras de colas entran por este gate; un mantenimiento
 * exclusivo espera a que terminen y bloquea nuevas escrituras hasta liberarse.
 */
let exclusiveWorkTail: Promise<void> = Promise.resolve();

/**
 * Serializes higher-level backup/restore orchestration before it pauses sync.
 * The queue is separate from the storage gate: callers wait here first, then
 * pause the sync loop and acquire the exclusive storage lock without allowing
 * a rejected second caller to resume another caller's loop.
 */
export async function serializeLocalMaintenance<T>(work: () => Promise<T>): Promise<T> {
  const previous = exclusiveWorkTail;
  let releaseTicket!: () => void;
  const ticket = new Promise<void>((resolve) => { releaseTicket = resolve; });
  exclusiveWorkTail = previous.then(() => ticket, () => ticket);
  await previous;
  try {
    return await work();
  } finally {
    releaseTicket();
  }
}

let maintenanceActive = false;
let maintenancePromise: Promise<void> | null = null;
let releaseMaintenance: (() => void) | null = null;
let activeMutations = 0;
let idleWaiters: Array<() => void> = [];

function signalIdle(): void {
  if (activeMutations !== 0) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  waiters.forEach((resolve) => resolve());
}

async function enterMutation(): Promise<void> {
  while (maintenanceActive && maintenancePromise) {
    await maintenancePromise;
  }
  activeMutations += 1;
  // No await occurs between the exclusivity check and increment, so a
  // maintenance request cannot slip between them on the JS event loop.
}

function leaveMutation(): void {
  activeMutations = Math.max(0, activeMutations - 1);
  signalIdle();
}

/** Ejecuta una mutación de una cola/local key-value bajo el gate compartido. */
export async function withLocalStorageMutation<T>(work: () => Promise<T>): Promise<T> {
  await enterMutation();
  try {
    return await work();
  } finally {
    leaveMutation();
  }
}

/**
 * Adquiere exclusividad para capturar/restaurar SQLite + AsyncStorage.
 * La función devuelta libera el gate y debe llamarse exactamente una vez.
 */
export async function acquireLocalMaintenance(): Promise<() => void> {
  if (maintenanceActive) {
    throw new Error('Ya hay una operación de backup/restauración local en curso');
  }

  maintenanceActive = true;
  maintenancePromise = new Promise<void>((resolve) => {
    releaseMaintenance = resolve;
  });

  if (activeMutations > 0) {
    await new Promise<void>((resolve) => idleWaiters.push(resolve));
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const release = releaseMaintenance;
    releaseMaintenance = null;
    maintenancePromise = null;
    maintenanceActive = false;
    release?.();
  };
}

export function isLocalMaintenanceActive(): boolean {
  return maintenanceActive;
}

/** Solo tests: restablece el coordinador cuando no hay operaciones pendientes. */
export function resetLocalMaintenanceForTests(): void {
  if (activeMutations > 0) throw new Error('No se puede resetear el gate mientras hay mutaciones');
  const release = releaseMaintenance;
  releaseMaintenance = null;
  maintenancePromise = null;
  maintenanceActive = false;
  release?.();
  signalIdle();
}
