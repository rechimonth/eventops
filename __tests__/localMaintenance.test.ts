import {
  acquireLocalMaintenance,
  resetLocalMaintenanceForTests,
  serializeLocalMaintenance,
  withLocalStorageMutation,
} from '../src/db/localMaintenance';

describe('local maintenance gate', () => {
  afterEach(() => resetLocalMaintenanceForTests());

  test('waits for active queue mutations before granting exclusivity', async () => {
    let finishMutation!: () => void;
    const mutation = withLocalStorageMutation(
      () => new Promise<void>((resolve) => { finishMutation = resolve; }),
    );
    let acquired = false;
    const acquire = acquireLocalMaintenance().then((release) => {
      acquired = true;
      return release;
    });

    await Promise.resolve();
    expect(acquired).toBe(false);
    finishMutation();
    await mutation;
    const release = await acquire;
    expect(acquired).toBe(true);
    release();
  });

  test('blocks new mutations while the exclusive backup lock is held', async () => {
    const release = await acquireLocalMaintenance();
    let completed = false;
    const mutation = withLocalStorageMutation(async () => {
      completed = true;
    });

    await Promise.resolve();
    expect(completed).toBe(false);
    release();
    await mutation;
    expect(completed).toBe(true);
  });

  test('releases exclusivity after an idempotent release call', async () => {
    const release = await acquireLocalMaintenance();
    release();
    release();
    await expect(withLocalStorageMutation(async () => 'ok')).resolves.toBe('ok');
  });

  test('serializes two backup/restore orchestration calls before they enter the sync pause', async () => {
    let finishFirst: (() => void) | null = null;
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    const first = serializeLocalMaintenance(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('first:start');
      await new Promise<void>((resolve) => { finishFirst = resolve; });
      order.push('first:end');
      active -= 1;
    });

    await Promise.resolve();
    const second = serializeLocalMaintenance(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('second:start');
      await Promise.resolve();
      order.push('second:end');
      active -= 1;
    });

    try {
      await Promise.resolve();
      expect(order).toEqual(['first:start']);
      expect(maxActive).toBe(1);
    } finally {
      finishFirst?.();
      await Promise.all([first, second]);
    }

    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    expect(maxActive).toBe(1);
  });

  test('rejects a second concurrent exclusive maintenance owner', async () => {
    const release = await acquireLocalMaintenance();
    await expect(acquireLocalMaintenance()).rejects.toThrow(/Ya hay una operación/);
    release();
  });
});
