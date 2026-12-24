-- 0005: tenencia de timeline_nodes.provider_id
--
-- Hueco real detectado al revisar 0003: la política de timeline_nodes solo
-- validaba `event_id`. Un usuario podía crear o editar un nodo propio
-- apuntando al `provider` de otro usuario. No hay lectura cruzada directa
-- (providers tiene su propia RLS), pero deja una referencia entre inquilinos
-- que cualquier join futuro sobre provider_id puede convertir en fuga, y
-- permite que el borrado de B arrastre filas de A.
--
-- Aditivo e idempotente: recrea solo las políticas INSERT/UPDATE de
-- timeline_nodes. No toca 0002/0003/0004.

-- La verificación es explícita sobre el dueño del evento del proveedor: no
-- depende de que la RLS de providers siga siendo estricta.
drop policy if exists timeline_nodes_owner_insert on public.timeline_nodes;

create policy timeline_nodes_owner_insert on public.timeline_nodes
  for insert to authenticated
  with check (
    exists (
      select 1 from public.events e
      where e.id = timeline_nodes.event_id and e.owner_id = auth.uid()
    )
    and (
      provider_id is null
      or exists (
        select 1
        from public.providers p
        join public.events pe on pe.id = p.event_id
        where p.id = timeline_nodes.provider_id
          and pe.owner_id = auth.uid()
      )
    )
  );

drop policy if exists timeline_nodes_owner_update on public.timeline_nodes;

create policy timeline_nodes_owner_update on public.timeline_nodes
  for update to authenticated
  using (
    exists (
      select 1 from public.events e
      where e.id = timeline_nodes.event_id and e.owner_id = auth.uid()
    )
  )
  with check (
    exists (
      select 1 from public.events e
      where e.id = timeline_nodes.event_id and e.owner_id = auth.uid()
    )
    and (
      provider_id is null
      or exists (
        select 1
        from public.providers p
        join public.events pe on pe.id = p.event_id
        where p.id = timeline_nodes.provider_id
          and pe.owner_id = auth.uid()
      )
    )
  );
