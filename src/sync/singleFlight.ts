/**
 * Deduplicación de ejecuciones concurrentes.
 *
 * Mientras una tarea está en vuelo, los llamadores reciben esa misma promesa en
 * lugar de arrancar otra. WatermelonDB aborta `synchronize()` concurrentes con
 * "Concurrent synchronization is not allowed", así que la app necesita una sola
 * sincronización a la vez aunque haya varios componentes pidiéndola.
 */
export interface SingleFlight<T> {
  run(task: () => Promise<T>): Promise<T>;
  isRunning(): boolean;
}

export function createSingleFlight<T>(): SingleFlight<T> {
  let inFlight: Promise<T> | null = null;

  return {
    isRunning: () => inFlight !== null,
    run(task) {
      if (inFlight) return inFlight;

      // `then(task)` difiere el arranque a un microtask: así `inFlight` ya está
      // asignado cuando la tarea empieza y dos llamadas síncronas no la duplican.
      const current = Promise.resolve()
        .then(task)
        .finally(() => {
          inFlight = null;
        });

      inFlight = current;
      return current;
    },
  };
}
