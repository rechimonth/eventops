import { schemaMigrations, addColumns, createTable } from '@nozbe/watermelondb/Schema/migrations';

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
    {
      // HITO 41: espejo local de la bitácora (pull-only).
      toVersion: 5,
      steps: [
        createTable({
          name: 'audit_logs',
          columns: [
            { name: 'event_id', type: 'string', isIndexed: true, isOptional: true },
            { name: 'actor', type: 'string' },
            { name: 'action', type: 'string' },
            { name: 'entity', type: 'string' },
            { name: 'entity_id', type: 'string' },
            { name: 'diff', type: 'string', isOptional: true },
            { name: 'created_at', type: 'number' },
            { name: 'updated_at', type: 'number' },
          ],
        }),
      ],
    },
    {
      // HITO 73: espejo local de los cobros (pull-only).
      toVersion: 6,
      steps: [
        createTable({
          name: 'payments',
          columns: [
            { name: 'event_id', type: 'string', isIndexed: true, isOptional: true },
            { name: 'status', type: 'string' },
            { name: 'status_detail', type: 'string', isOptional: true },
            { name: 'amount', type: 'number' },
            { name: 'currency', type: 'string', isOptional: true },
            { name: 'mp_last_updated', type: 'number' },
            { name: 'received_at', type: 'number' },
            { name: 'updated_at', type: 'number' },
          ],
        }),
      ],
    },
  ],
});
