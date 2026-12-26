import { resolveStorageMode, isPersistentStorage } from '../src/db/storageMode';
import { schema, SYNC_TABLES } from '../src/db/watermelonSchema';
import { migrations } from '../src/db/migrations';
import { PULL_ONLY_TABLES, isPullOnlyTable } from '../src/sync/tableScope';

const native = (isMock: boolean, forceSqlite = false) =>
  resolveStorageMode({ platform: 'android', isMock, forceSqlite });

describe('selección de almacenamiento local', () => {
  test('producción nativa usa SQLite persistente', () => {
    expect(native(false)).toBe('sqlite');
    expect(isPersistentStorage('sqlite')).toBe(true);
  });

  test('mock/demo nativo usa LokiJS en memoria (no persistente)', () => {
    expect(native(true)).toBe('lokijs-memory');
    expect(isPersistentStorage('lokijs-memory')).toBe(false);
  });

  test('EXPO_PUBLIC_USE_SQLITE fuerza SQLite incluso con mocks', () => {
    expect(native(true, true)).toBe('sqlite');
  });

  test('web usa IndexedDB persistente; mock web queda en memoria', () => {
    expect(resolveStorageMode({ platform: 'web', isMock: false, forceSqlite: false })).toBe(
      'lokijs-indexeddb',
    );
    expect(isPersistentStorage('lokijs-indexeddb')).toBe(true);
    expect(resolveStorageMode({ platform: 'web', isMock: true, forceSqlite: false })).toBe(
      'lokijs-memory',
    );
  });
});

describe('espejo local del esquema remoto', () => {
  const columnsOf = (table: string): string[] =>
    (schema.tables as unknown as Record<string, { columnArray: { name: string }[] }>)[table]
      .columnArray.map((c) => c.name);

  const writableTables = SYNC_TABLES.filter((table) => !isPullOnlyTable(table));

  test('v6 y migraciones cubren la actualización desde v3', () => {
    expect(schema.version).toBe(6);
    expect(migrations.maxVersion).toBe(schema.version);
    expect(migrations.minVersion).toBe(3);
  });

  test.each([...writableTables])('%s tiene columnas de soft delete y LWW', (table) => {
    const names = columnsOf(table);
    expect(names).toEqual(expect.arrayContaining(['is_deleted', 'last_write_at', 'last_writer']));
  });

  // HITO 41: la bitácora la escribe el trigger en Postgres. El cliente solo la
  // trae por pull, así que no lleva tombstone ni reloj de edición.
  test.each([...PULL_ONLY_TABLES])('%s es pull-only: reloj de pull, sin soft delete', (table) => {
    const names = columnsOf(table);
    expect(names).toContain('updated_at');
    expect(names).not.toContain('is_deleted');
    expect(names).not.toContain('last_write_at');
    expect(SYNC_TABLES).toContain(table);
  });

  test('events incluye owner_id (raíz de propiedad)', () => {
    expect(columnsOf('events')).toContain('owner_id');
  });

  test('la migración v6 crea el espejo de pagos con las mismas columnas', () => {
    type Step = { type: string; schema?: { name: string; columnArray: { name: string }[] } };
    const spec = migrations as unknown as {
      sortedMigrations: { toVersion: number; steps: Step[] }[];
    };
    const step = spec.sortedMigrations.find((m) => m.toVersion === 6)!.steps.find(
      (s) => s.type === 'create_table',
    );
    expect(step?.schema?.name).toBe('payments');
    expect(step?.schema?.columnArray.map((c) => c.name)).toEqual(columnsOf('payments'));
  });
});
