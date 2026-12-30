-- HITO 100: `timeline_nodes` era la única tabla espejada sin `created_at`.
--
-- El espejo local (src/sync/mapping.ts, TABLE_COLUMNS), el esquema WatermelonDB y
-- el modelo declaran `created_at` en las siete tablas, pero esta era la única sin
-- la columna en Postgres. Consecuencia: `localToRemote` la incluía en CADA upsert,
-- PostgREST lo rechazaba por esquema (42703, "column created_at does not exist"),
-- la fila se clasificaba como no-reintentable y terminaba en cuarentena. Es decir:
-- el cronograma no salía nunca del dispositivo. El pull tampoco podía traer una
-- fecha de creación que no existía; la fila local quedaba sin `created_at`, que en
-- WatermelonDB es una columna de fecha obligatoria.
--
-- Aditivo e idempotente. El backfill usa `updated_at` (0002, not null), así que
-- ninguna fila queda sin fecha de creación; `starts_at` es el último recurso por
-- si una fila vieja tuviera `updated_at` nulo por algún camino anterior a 0002.
--
-- `not null` a propósito: la columna local es una fecha obligatoria, y una fila
-- remota con `created_at` nulo rompería la creación del registro al traerla.
alter table public.timeline_nodes add column if not exists created_at timestamptz;

update public.timeline_nodes
   set created_at = coalesce(updated_at, starts_at, now())
 where created_at is null;

alter table public.timeline_nodes alter column created_at set default now();
alter table public.timeline_nodes alter column created_at set not null;
