-- HITO 10: auditoría uniforme para todas las entidades del evento.
--
-- Hasta 0007 solo `guests` generaba `audit_logs`. `providers`, `budget_items`,
-- `timeline_nodes` y la raíz `events` no dejaban rastro. Esta migración:
--   * generaliza el trigger a `log_row_change()` (maneja `events`, que usa
--     `id` como event_id, y las tablas hijas, que usan `event_id`);
--   * engancha un trigger AFTER INSERT/UPDATE/DELETE en cada tabla;
--   * conserva SECURITY DEFINER + search_path fijo: los clientes siguen SIN
--     poder escribir `audit_logs` (solo lo hace el trigger);
--   * no audita borrados en cascada cuando el evento padre ya no existe
--     (evita violar la FK de audit_logs.event_id).
--
-- Aditivo e idempotente. No modifica 0002..0007 ni schema.sql.

create or replace function public.log_row_change()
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
  if tg_table_name = 'events' then
    if tg_op = 'DELETE' then
      ev := old.id;
      row_id := old.id;
      old_row := to_jsonb(old);
    elsif tg_op = 'UPDATE' then
      ev := new.id;
      row_id := new.id;
      old_row := to_jsonb(old);
      new_row := to_jsonb(new);
    else
      ev := new.id;
      row_id := new.id;
      new_row := to_jsonb(new);
    end if;
  else
    if tg_op = 'DELETE' then
      ev := old.event_id;
      row_id := old.id;
      old_row := to_jsonb(old);
    elsif tg_op = 'UPDATE' then
      ev := new.event_id;
      row_id := new.id;
      old_row := to_jsonb(old);
      new_row := to_jsonb(new);
    else
      ev := new.event_id;
      row_id := new.id;
      new_row := to_jsonb(new);
    end if;
  end if;

  -- Evento borrado en cascada: no hay padre al que referenciar.
  if ev is null or not exists (select 1 from public.events e where e.id = ev) then
    return null;
  end if;

  actor := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub',
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    session_user
  );

  insert into public.audit_logs(event_id, actor, action, entity, entity_id, diff)
  values (ev, actor, tg_op, tg_table_name, row_id::text,
          jsonb_build_object('old', old_row, 'new', new_row));
  return null;
end;
$$;

-- Reemplaza el trigger específico de guests y cubre el resto de entidades.
drop trigger if exists trg_guest_audit on public.guests;
drop trigger if exists trg_guests_audit on public.guests;
create trigger trg_guests_audit
  after insert or update or delete on public.guests
  for each row execute function public.log_row_change();

drop trigger if exists trg_providers_audit on public.providers;
create trigger trg_providers_audit
  after insert or update or delete on public.providers
  for each row execute function public.log_row_change();

drop trigger if exists trg_budget_items_audit on public.budget_items;
create trigger trg_budget_items_audit
  after insert or update or delete on public.budget_items
  for each row execute function public.log_row_change();

drop trigger if exists trg_timeline_nodes_audit on public.timeline_nodes;
create trigger trg_timeline_nodes_audit
  after insert or update or delete on public.timeline_nodes
  for each row execute function public.log_row_change();

drop trigger if exists trg_events_audit on public.events;
create trigger trg_events_audit
  after insert or update or delete on public.events
  for each row execute function public.log_row_change();
