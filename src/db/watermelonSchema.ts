import { appSchema, tableSchema } from '@nozbe/watermelondb';

// WatermelonDB: espejo local de Supabase. Debe cubrir TODAS las columnas
// sincronizadas (incluido is_deleted y los campos LWW) para que pull/push no
// pierdan datos.
//
// v4: se agregaron is_deleted, last_write_at, last_writer, owner_id y
// timestamps que faltaban (ver src/db/migrations.ts).
export const schema = appSchema({
  version: 4,
  tables: [
    tableSchema({ name: 'events', columns: [
      { name: 'owner_id', type: 'string', isIndexed: true },
      { name: 'name', type: 'string' },
      { name: 'event_date', type: 'number' },
      { name: 'venue', type: 'string', isOptional: true },
      { name: 'venue_lat', type: 'number', isOptional: true },
      { name: 'venue_lng', type: 'number', isOptional: true },
      { name: 'mode', type: 'string' },
      { name: 'guest_count', type: 'number' },
      { name: 'is_deleted', type: 'boolean' },
      { name: 'last_write_at', type: 'number' },
      { name: 'last_writer', type: 'string', isOptional: true },
      { name: 'created_at', type: 'number' },
      { name: 'updated_at', type: 'number' },
    ]}),
    tableSchema({ name: 'guests', columns: [
      { name: 'event_id', type: 'string', isIndexed: true },
      { name: 'full_name', type: 'string' },
      { name: 'phone', type: 'string', isOptional: true },
      { name: 'invite_slug', type: 'string', isOptional: true, isIndexed: true },
      { name: 'rsvp_status', type: 'string' },
      { name: 'dietary', type: 'string', isOptional: true },
      { name: 'table_id', type: 'string', isOptional: true },
      { name: 'source', type: 'string', isOptional: true },
      { name: 'is_deleted', type: 'boolean' },
      { name: 'last_write_at', type: 'number' },
      { name: 'last_writer', type: 'string', isOptional: true },
      { name: 'created_at', type: 'number' },
      { name: 'updated_at', type: 'number' },
    ]}),
    tableSchema({ name: 'providers', columns: [
      { name: 'event_id', type: 'string', isIndexed: true },
      { name: 'category', type: 'string' },
      { name: 'name', type: 'string' },
      { name: 'phone', type: 'string', isOptional: true },
      { name: 'status', type: 'string' },
      { name: 'scheduled_at', type: 'number', isOptional: true },
      { name: 'duration_min', type: 'number' },
      { name: 'depends_on', type: 'string', isOptional: true },
      { name: 'qr_token', type: 'string', isIndexed: true },
      { name: 'is_deleted', type: 'boolean' },
      { name: 'last_write_at', type: 'number' },
      { name: 'last_writer', type: 'string', isOptional: true },
      { name: 'created_at', type: 'number' },
      { name: 'updated_at', type: 'number' },
    ]}),
    tableSchema({ name: 'budget_items', columns: [
      { name: 'event_id', type: 'string', isIndexed: true },
      { name: 'concept', type: 'string' },
      { name: 'amount', type: 'number' },
      { name: 'tax_rate', type: 'number' },
      { name: 'is_deleted', type: 'boolean' },
      { name: 'last_write_at', type: 'number' },
      { name: 'last_writer', type: 'string', isOptional: true },
      { name: 'created_at', type: 'number' },
      { name: 'updated_at', type: 'number' },
    ]}),
    tableSchema({ name: 'timeline_nodes', columns: [
      { name: 'event_id', type: 'string', isIndexed: true },
      { name: 'provider_id', type: 'string', isOptional: true },
      { name: 'title', type: 'string' },
      { name: 'starts_at', type: 'number' },
      { name: 'ends_at', type: 'number' },
      { name: 'sort_order', type: 'number' },
      { name: 'is_deleted', type: 'boolean' },
      { name: 'last_write_at', type: 'number' },
      { name: 'last_writer', type: 'string', isOptional: true },
      { name: 'created_at', type: 'number' },
      { name: 'updated_at', type: 'number' },
    ]}),
  ],
});

export const SYNC_TABLES = ['events', 'guests', 'providers', 'budget_items', 'timeline_nodes'] as const;
