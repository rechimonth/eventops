import { createSerialQueue } from '../src/sync/serialQueue';

// HITO 80: `synchronize()` no admite corridas concurrentes. La cola serial es
// la que garantiza que un refresco pedido después de una escritura arranque
// DESPUÉS de la corrida que ya estaba en vuelo (un `singleFlight` se uniría a
// ella y devolvería datos anteriores a la escritura).

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('cola serial (HITO 80)', () => {
  test('dos tareas no se solapan nunca', async () => {
    const queue = createSerialQueue();
    let running = 0;
    let maxRunning = 0;

    const task = async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await tick();
      running -= 1;
      return 'ok';
    };

    await Promise.all([queue.run(task), queue.run(task), queue.run(task)]);
    expect(maxRunning).toBe(1);
  });

  test('una tarea encolada arranca recién cuando la anterior terminó', async () => {
    const queue = createSerialQueue();
    const events: string[] = [];
    const first = deferred<void>();

    const a = queue.run(async () => {
      events.push('a:start');
      await first.promise;
      events.push('a:end');
    });
    const b = queue.run(async () => {
      events.push('b:start');
    });

    await tick();
    expect(events).toEqual(['a:start']);
    first.resolve();
    await Promise.all([a, b]);
    expect(events).toEqual(['a:start', 'a:end', 'b:start']);
  });

  test('cada llamada es una ejecución propia: no deduplica', async () => {
    const queue = createSerialQueue();
    let runs = 0;
    const task = async () => {
      runs += 1;
      return runs;
    };

    const results = await Promise.all([queue.run(task), queue.run(task)]);
    expect(results).toEqual([1, 2]);
  });

  test('el resultado y el error llegan al llamador correcto', async () => {
    const queue = createSerialQueue();
    const failing = queue.run(async () => {
      throw new Error('boom');
    });
    const ok = queue.run(async () => 42);

    await expect(failing).rejects.toThrow('boom');
    await expect(ok).resolves.toBe(42);
  });

  test('un fallo no bloquea las tareas siguientes', async () => {
    const queue = createSerialQueue();
    const events: string[] = [];

    const first = queue.run(async () => {
      events.push('fails');
      throw new Error('boom');
    });
    const second = queue.run(async () => {
      events.push('runs');
      return 'ok';
    });

    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('ok');
    expect(events).toEqual(['fails', 'runs']);
  });

  test('size() cuenta lo que está en vuelo y lo que espera', async () => {
    const queue = createSerialQueue();
    expect(queue.size()).toBe(0);

    const gate = deferred<void>();
    const first = queue.run(() => gate.promise);
    const second = queue.run(async () => 'ok');
    expect(queue.size()).toBe(2);

    gate.resolve();
    await Promise.all([first, second]);
    await tick();
    expect(queue.size()).toBe(0);
  });
});
