-- 0029_event_restore_cascade.sql
-- HITO 88: la papelera. Restaurar un evento restaura sus datos operativos.
--
-- 0028 hizo que borrar un evento cascadee a `guests`, `providers`,
-- `budget_items` y `timeline_nodes`. Faltaba el camino inverso: el borrado es
-- lógico y el dueño "podía" recuperar las filas con SQL, pero la app no tenía
-- forma de hacerlo. Un organizador que borraba su único evento quedaba en
-- "Sin eventos todavía" sin retorno.
--
-- Dos piezas:
--
--   1. `restore_event(uuid)` — RPC INVOKER (no DEFINER): corre con los permisos
--      y el RLS del llamante, así que sólo el dueño puede revivir su evento
--      (la política de UPDATE de 0003 filtra al resto a 0 filas). Devuelve
--      cuántas filas restauró: 0 = no existe, no es suyo, o ya estaba vivo.
--      El reloj LWW lo pone el SERVIDOR (`clock_timestamp()`), no el
--      dispositivo: un reloj atrasado en el móvil no puede dejar la
--      restauración en 0 filas por perder contra el tombstone, y 0011 sigue
--      siendo la autoridad (new > old => resurrección explícita).
--
--   2. Trigger AFTER UPDATE sobre `events` (vivo <- borrado) que restaura los
--      hijos que la cascada de 0028 había borrado, marcados con
--      `last_writer = 'owner:event-delete'`. Un hijo borrado a mano por el
--      usuario (otro `last_writer`) NO revive: la cascada no es dueña de esa
--      decisión. Igual que 0028, es SECURITY DEFINER porque el UPDATE del
--      evento ya pasó por RLS y la función sólo escribe los hijos de ESE
--      evento; no lee ni toca otros inquilinos. El reloj de los hijos usa
--      `greatest(clock_timestamp(), old + 1ms)` para que un push posterior con
--      reloj viejo no los vuelva a borrar (misma regla que 0028).
--
-- Aditiva e idempotente. No modifica 0002..0028.

create or replace function public.restore_event(p_event_id uuid)
returns integer
language sql
security invoker
set search_path = public, pg_temp
as $fn$
  with restored as (
    update public.events
       set is_deleted = false,
           last_write_at = greatest(
             clock_timestamp(),
             coalesce(last_write_at, 'epoch'::timestamptz) + interval '1 millisecond'
           ),
           last_writer = 'owner:event-restore'
     where id = p_event_id
       and coalesce(is_deleted, false) = true
     returning 1
  )
  select count(*)::integer from restored
$fn$;

revoke all on function public.restore_event(uuid) from public;
grant execute on function public.restore_event(uuid) to authenticated, service_role;

create or replace function public.cascade_event_restore()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  t text;
begin
  foreach t in array array['guests', 'providers', 'budget_items', 'timeline_nodes'] loop
    execute format(
      'update public.%I
          set is_deleted = false,
              last_write_at = greatest(
                clock_timestamp(),
                coalesce(last_write_at, ''epoch''::timestamptz) + interval ''1 millisecond''
              ),
              last_writer = %L
        where event_id = $1
          and coalesce(is_deleted, false) = true
          and last_writer = %L',
      t, 'owner:event-restore', 'owner:event-delete'
    ) using new.id;
  end loop;

  return new;
end
$fn$;

drop trigger if exists trg_events_cascade_restore on public.events;
create trigger trg_events_cascade_restore
  after update on public.events
  for each row
  when (not new.is_deleted and coalesce(old.is_deleted, false))
  execute function public.cascade_event_restore();

revoke all on function public.cascade_event_restore() from public;
grant execute on function public.cascade_event_restore() to authenticated, service_role;

-- La papelera lista los tombstones del dueño ordenados por `updated_at desc`.
create index if not exists idx_events_trash
  on public.events (owner_id, updated_at desc)
  where is_deleted;
