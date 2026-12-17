-- HITO 8: índices para el pull por cursor con ventana de solape.
--
-- El pull incremental filtra por `updated_at >= cursor - solape` e incluye
-- tombstones (`is_deleted = true`) para propagar borrados. Los índices de 0004
-- son parciales (`where is_deleted = false`), así que no cubren las filas
-- borradas. Estos índices cubren `updated_at` en todas las filas de las 5 tablas
-- de sincronización.
--
-- Aditivo e idempotente: no toca 0002..0006.

create index if not exists idx_events_updated_at
  on public.events(updated_at);
create index if not exists idx_guests_updated_at
  on public.guests(updated_at);
create index if not exists idx_providers_updated_at
  on public.providers(updated_at);
create index if not exists idx_budget_items_updated_at
  on public.budget_items(updated_at);
create index if not exists idx_timeline_nodes_updated_at
  on public.timeline_nodes(updated_at);
