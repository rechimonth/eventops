/**
 * HITO 80: cola de un solo carril para `synchronize()`.
 *
 * `createSingleFlight` (HITO 26) deduplica: dos llamadas simultáneas comparten
 * la corrida en vuelo y ambas reciben el mismo resultado. Eso es lo correcto
 * para el bucle periódico, pero NO para una petición que necesita datos
 * escritos después de que la corrida en vuelo empezó. Ejemplo real: el
 * organizador concilia cobros (el servidor los escribe en ese momento) y quiere
 * verlos ya; unirse a la corrida en vuelo devolvería un pull anterior a esas
 * filas y el panel seguiría vacío.
 *
 * Esta cola espera a que la tarea anterior termine y arranca una corrida nueva.
 * No deduplica: cada llamada es una ejecución propia.
 */
export interface SerialQueue {
  run<T>(task: () => Promise<T>): Promise<T>;
  /** Tareas pendientes (en vuelo + en cola). 0 = cola vacía. */
  size(): number;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;

  return {
    size: () => pending,
    run<T>(task: () => Promise<T>): Promise<T> {
      pending += 1;
      // `then(task, task)` arranca también cuando la anterior falló: un error
      // de un ciclo no debe bloquear los siguientes.
      const result = tail.then(task, task);
      // La cola nunca queda rechazada (el error se propaga por `result`), así
      // que no hay rejection sin manejar en el encadenamiento interno.
      tail = result.then(
        () => undefined,
        () => undefined,
      ).finally(() => {
        pending -= 1;
      });
      return result;
    },
  };
}
