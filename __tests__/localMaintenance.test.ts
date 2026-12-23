import {
  acquireLocalMaintenance,
  resetLocalMaintenanceForTests,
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

  test('rejects a second concurrent exclusive maintenance owner', async () => {
    const release = await acquireLocalMaintenance();
    await expect(acquireLocalMaintenance()).rejects.toThrow(/Ya hay una operación/);
    release();
  });
});
