import { resolveStorageMode, isPersistentStorage } from '../src/db/storageMode';
import { schema, SYNC_TABLES } from '../src/db/watermelonSchema';
import { migrations } from '../src/db/migrations';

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

  test('v4 y migraciones cubren la actualización desde v3', () => {
    expect(schema.version).toBe(4);
    expect(migrations.maxVersion).toBe(schema.version);
    expect(migrations.minVersion).toBe(3);
  });

  test.each([...SYNC_TABLES])('%s tiene columnas de soft delete y LWW', (table) => {
    const names = columnsOf(table);
    expect(names).toEqual(expect.arrayContaining(['is_deleted', 'last_write_at', 'last_writer']));
  });

  test('events incluye owner_id (raíz de propiedad)', () => {
    expect(columnsOf('events')).toContain('owner_id');
  });
});
