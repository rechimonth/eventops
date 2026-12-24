-- Cobertura uniforme de columnas de sincronización (LWW + soft delete).
-- 0002 cubrió guests/providers/budget_items/timeline_nodes; faltaban events y
-- los relojes LWW de varias tablas. Aditivo e idempotente.
--
-- Convención: last_write_at/last_writer son el reloj y el autor del último
-- cambio; is_deleted es el tombstone (prohibido el DELETE real desde la app).

alter table public.events add column if not exists is_deleted boolean not null default false;
alter table public.events add column if not exists last_write_at timestamptz not null default now();
alter table public.events add column if not exists last_writer text;

alter table public.providers add column if not exists last_write_at timestamptz not null default now();
alter table public.providers add column if not exists last_writer text;

alter table public.budget_items add column if not exists last_write_at timestamptz not null default now();
alter table public.budget_items add column if not exists last_writer text;

alter table public.timeline_nodes add column if not exists last_write_at timestamptz not null default now();
alter table public.timeline_nodes add column if not exists last_writer text;

-- Pull incremental: (evento, reloj) por tabla. guests ya tiene idx_guests_sync.
create index if not exists idx_events_sync
  on public.events(owner_id, updated_at) where is_deleted = false;
create index if not exists idx_providers_sync
  on public.providers(event_id, updated_at) where is_deleted = false;
create index if not exists idx_budget_items_sync
  on public.budget_items(event_id, updated_at) where is_deleted = false;
create index if not exists idx_timeline_nodes_sync
  on public.timeline_nodes(event_id, updated_at) where is_deleted = false;
