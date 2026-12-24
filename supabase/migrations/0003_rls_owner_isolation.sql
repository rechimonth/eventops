-- 0003_rls_owner_isolation.sql
-- Aislamiento real por propietario para el modelo actual: events.owner_id es la raíz.
-- No reescribe migraciones históricas; es aditivo e idempotente.
--
-- Reglas:
--   * events: solo el dueño autenticado (SELECT/INSERT/UPDATE/DELETE).
--   * guests/providers/budget_items/timeline_nodes: solo si el event_id pertenece
--     a un evento del usuario autenticado, tanto en USING como en WITH CHECK.
--   * audit_logs: el dueño solo lee la auditoría de sus eventos. Los clientes NO
--     pueden escribir auditoría; lo hacen los triggers (SECURITY DEFINER).
--   * anon no recibe acceso a guests: el RSVP público sigue pasando por el backend
--     con service_role (POST /rsvp por invite_slug).

-- 1) owner_id por defecto = usuario autenticado (auth.uid()).
alter table public.events alter column owner_id set default auth.uid();

-- 2) RLS activo en todo el dominio (idempotente).
alter table public.events enable row level security;
alter table public.guests enable row level security;
alter table public.providers enable row level security;
alter table public.budget_items enable row level security;
alter table public.timeline_nodes enable row level security;
alter table public.audit_logs enable row level security;

-- 3) events: aislamiento por owner_id.
drop policy if exists events_owner_select on public.events;
create policy events_owner_select on public.events
  for select to authenticated
  using (owner_id = auth.uid());

drop policy if exists events_owner_insert on public.events;
create policy events_owner_insert on public.events
  for insert to authenticated
  with check (owner_id = auth.uid());

drop policy if exists events_owner_update on public.events;
create policy events_owner_update on public.events
  for update to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

drop policy if exists events_owner_delete on public.events;
create policy events_owner_delete on public.events
  for delete to authenticated
  using (owner_id = auth.uid());

-- 4) guests: solo eventos del dueño.
drop policy if exists guests_owner_select on public.guests;
create policy guests_owner_select on public.guests
  for select to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = guests.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists guests_owner_insert on public.guests;
create policy guests_owner_insert on public.guests
  for insert to authenticated
  with check (exists (
    select 1 from public.events e
    where e.id = guests.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists guests_owner_update on public.guests;
create policy guests_owner_update on public.guests
  for update to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = guests.event_id and e.owner_id = auth.uid()
  ))
  with check (exists (
    select 1 from public.events e
    where e.id = guests.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists guests_owner_delete on public.guests;
create policy guests_owner_delete on public.guests
  for delete to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = guests.event_id and e.owner_id = auth.uid()
  ));

-- 5) providers: solo eventos del dueño.
drop policy if exists providers_owner_select on public.providers;
create policy providers_owner_select on public.providers
  for select to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = providers.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists providers_owner_insert on public.providers;
create policy providers_owner_insert on public.providers
  for insert to authenticated
  with check (exists (
    select 1 from public.events e
    where e.id = providers.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists providers_owner_update on public.providers;
create policy providers_owner_update on public.providers
  for update to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = providers.event_id and e.owner_id = auth.uid()
  ))
  with check (exists (
    select 1 from public.events e
    where e.id = providers.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists providers_owner_delete on public.providers;
create policy providers_owner_delete on public.providers
  for delete to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = providers.event_id and e.owner_id = auth.uid()
  ));

-- 6) budget_items: solo eventos del dueño.
drop policy if exists budget_items_owner_select on public.budget_items;
create policy budget_items_owner_select on public.budget_items
  for select to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = budget_items.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists budget_items_owner_insert on public.budget_items;
create policy budget_items_owner_insert on public.budget_items
  for insert to authenticated
  with check (exists (
    select 1 from public.events e
    where e.id = budget_items.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists budget_items_owner_update on public.budget_items;
create policy budget_items_owner_update on public.budget_items
  for update to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = budget_items.event_id and e.owner_id = auth.uid()
  ))
  with check (exists (
    select 1 from public.events e
    where e.id = budget_items.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists budget_items_owner_delete on public.budget_items;
create policy budget_items_owner_delete on public.budget_items
  for delete to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = budget_items.event_id and e.owner_id = auth.uid()
  ));

-- 7) timeline_nodes: solo eventos del dueño.
drop policy if exists timeline_nodes_owner_select on public.timeline_nodes;
create policy timeline_nodes_owner_select on public.timeline_nodes
  for select to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = timeline_nodes.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists timeline_nodes_owner_insert on public.timeline_nodes;
create policy timeline_nodes_owner_insert on public.timeline_nodes
  for insert to authenticated
  with check (exists (
    select 1 from public.events e
    where e.id = timeline_nodes.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists timeline_nodes_owner_update on public.timeline_nodes;
create policy timeline_nodes_owner_update on public.timeline_nodes
  for update to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = timeline_nodes.event_id and e.owner_id = auth.uid()
  ))
  with check (exists (
    select 1 from public.events e
    where e.id = timeline_nodes.event_id and e.owner_id = auth.uid()
  ));

drop policy if exists timeline_nodes_owner_delete on public.timeline_nodes;
create policy timeline_nodes_owner_delete on public.timeline_nodes
  for delete to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = timeline_nodes.event_id and e.owner_id = auth.uid()
  ));

-- 8) audit_logs: lectura solo del dueño. Sin políticas de escritura:
--    los clientes no insertan/actualizan/borran auditoría.
drop policy if exists audit_logs_owner_select on public.audit_logs;
create policy audit_logs_owner_select on public.audit_logs
  for select to authenticated
  using (exists (
    select 1 from public.events e
    where e.id = audit_logs.event_id and e.owner_id = auth.uid()
  ));

-- 9) Trigger de auditoría endurecido: SECURITY DEFINER para poder escribir
--    audit_logs sin abrir INSERT a los clientes. Registra el actor real desde
--    el claim JWT y evita violar la FK si el evento se borra en cascada.
create or replace function public.log_guest_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  ev uuid;
  row_id uuid;
  actor text;
  old_row jsonb;
  new_row jsonb;
begin
  if tg_op = 'INSERT' then
    ev := new.event_id;
    row_id := new.id;
    new_row := to_jsonb(new);
  elsif tg_op = 'UPDATE' then
    ev := new.event_id;
    row_id := new.id;
    old_row := to_jsonb(old);
    new_row := to_jsonb(new);
  else
    ev := old.event_id;
    row_id := old.id;
    old_row := to_jsonb(old);
  end if;

  -- Evento borrado en cascada: no hay padre al que referenciar.
  if ev is null or not exists (select 1 from public.events e where e.id = ev) then
    return null;
  end if;

  actor := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub',
    session_user
  );

  insert into public.audit_logs(event_id, actor, action, entity, entity_id, diff)
  values (ev, actor, tg_op, tg_table_name, row_id::text,
          jsonb_build_object('old', old_row, 'new', new_row));
  return null;
end;
$$;

drop trigger if exists trg_guest_audit on public.guests;
create trigger trg_guest_audit after insert or update or delete on public.guests
for each row execute function public.log_guest_change();

-- 10) Privilegios: anon sin acceso al dominio; authenticated con RLS aplicado;
--     service_role (solo backend) conserva acceso completo.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.events, public.guests, public.providers,
      public.budget_items, public.timeline_nodes, public.audit_logs from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant select, insert, update, delete on public.events, public.guests,
      public.providers, public.budget_items, public.timeline_nodes to authenticated;
    grant select on public.audit_logs to authenticated;
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on public.events, public.guests, public.providers,
      public.budget_items, public.timeline_nodes, public.audit_logs to service_role;
  end if;
end $$;
