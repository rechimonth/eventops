import { createSingleFlight } from '../src/sync/singleFlight';

// HITO 26: WatermelonDB aborta `synchronize()` concurrentes, así que la app
// necesita que varias peticiones simultáneas compartan una sola ejecución.
describe('single flight (HITO 26)', () => {
  test('dos llamadas concurrentes comparten una sola ejecución', async () => {
    const flight = createSingleFlight<number>();
    let calls = 0;
    const task = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return 7;
    };

    const [a, b] = await Promise.all([flight.run(task), flight.run(task)]);

    expect(calls).toBe(1);
    expect(a).toBe(7);
    expect(b).toBe(7);
  });

  test('tres llamadas sincrónicas no arrancan tres tareas', async () => {
    const flight = createSingleFlight<string>();
    let calls = 0;
    const task = async () => {
      calls += 1;
      return 'ok';
    };

    const results = await Promise.all([flight.run(task), flight.run(task), flight.run(task)]);

    expect(calls).toBe(1);
    expect(results).toEqual(['ok', 'ok', 'ok']);
  });

  test('al terminar, una llamada nueva vuelve a ejecutar la tarea', async () => {
    const flight = createSingleFlight<number>();
    let calls = 0;
    const task = async () => {
      calls += 1;
      return calls;
    };

    expect(await flight.run(task)).toBe(1);
    expect(await flight.run(task)).toBe(2);
    expect(calls).toBe(2);
  });

  test('isRunning refleja si hay una ejecución en vuelo', async () => {
    const flight = createSingleFlight<void>();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const running = flight.run(() => gate);
    expect(flight.isRunning()).toBe(true);

    release();
    await running;
    expect(flight.isRunning()).toBe(false);
  });

  test('un rechazo llega a todos los llamadores y libera el bloqueo', async () => {
    const flight = createSingleFlight<void>();
    let calls = 0;
    const failing = async () => {
      calls += 1;
      throw new Error('boom');
    };

    const results = await Promise.allSettled([flight.run(failing), flight.run(failing)]);

    expect(calls).toBe(1);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(flight.isRunning()).toBe(false);
    // Tras el fallo la tarea se puede volver a intentar.
    await expect(flight.run(async () => undefined)).resolves.toBeUndefined();
  });
});
