import { schemaMigrations, addColumns } from '@nozbe/watermelondb/Schema/migrations';

// Migraciones locales de WatermelonDB. v3 -> v4: completar el espejo de
// Supabase (soft delete, LWW y columnas que faltaban). Los valores por defecto
// los aplica WatermelonDB al agregar cada columna.
export const migrations = schemaMigrations({
  migrations: [
    {
      toVersion: 4,
      steps: [
        addColumns({
          table: 'events',
          columns: [
            { name: 'owner_id', type: 'string', isIndexed: true },
            { name: 'venue_lat', type: 'number', isOptional: true },
            { name: 'venue_lng', type: 'number', isOptional: true },
            { name: 'is_deleted', type: 'boolean' },
            { name: 'last_write_at', type: 'number' },
            { name: 'last_writer', type: 'string', isOptional: true },
            { name: 'created_at', type: 'number' },
          ],
        }),
        addColumns({
          table: 'guests',
          columns: [
            { name: 'invite_slug', type: 'string', isOptional: true, isIndexed: true },
            { name: 'source', type: 'string', isOptional: true },
            { name: 'is_deleted', type: 'boolean' },
            { name: 'created_at', type: 'number' },
            { name: 'updated_at', type: 'number' },
          ],
        }),
        addColumns({
          table: 'providers',
          columns: [
            { name: 'phone', type: 'string', isOptional: true },
            { name: 'is_deleted', type: 'boolean' },
            { name: 'last_write_at', type: 'number' },
            { name: 'last_writer', type: 'string', isOptional: true },
            { name: 'created_at', type: 'number' },
            { name: 'updated_at', type: 'number' },
          ],
        }),
        addColumns({
          table: 'budget_items',
          columns: [
            { name: 'is_deleted', type: 'boolean' },
            { name: 'last_write_at', type: 'number' },
            { name: 'last_writer', type: 'string', isOptional: true },
            { name: 'created_at', type: 'number' },
            { name: 'updated_at', type: 'number' },
          ],
        }),
        addColumns({
          table: 'timeline_nodes',
          columns: [
            { name: 'is_deleted', type: 'boolean' },
            { name: 'last_write_at', type: 'number' },
            { name: 'last_writer', type: 'string', isOptional: true },
            { name: 'created_at', type: 'number' },
            { name: 'updated_at', type: 'number' },
          ],
        }),
      ],
    },
  ],
});
