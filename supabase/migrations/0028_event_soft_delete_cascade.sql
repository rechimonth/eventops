-- 0028_event_soft_delete_cascade.sql
-- HITO 87: borrar un evento borra también sus datos operativos.
--
-- Hasta 0027 el único borrado posible era por fila (`is_deleted = true` en una
-- tabla concreta). La app expone `deleteRecord('events', ...)` y `team.ts`
-- documenta que el propietario puede borrar el evento, pero marcar sólo la fila
-- raíz dejaba huérfanos a `guests`, `providers`, `budget_items` y
-- `timeline_nodes`: seguían vivos en el servidor (legibles por el dueño y por
-- los colaboradores), se seguían trayendo en cada pull y sólo desaparecían de
-- la UI porque el evento ya no se listaba.
--
-- Este trigger replica en el servidor la cascada que el cliente aplica en
-- `repository.softDeleteEvent()`. Es la autoridad: un dispositivo que borra el
-- evento sin tener todos los hijos en local (o un cliente antiguo) igual deja
-- el servidor consistente, porque el push del tombstone del evento dispara la
-- cascada acá.
--
-- Decisiones:
--   * AFTER UPDATE con `when (new.is_deleted and not coalesce(old.is_deleted,false))`:
--     sólo actúa en la transición vivo -> borrado, nunca en una edición normal
--     ni al re-borrar (idempotente).
--   * `last_write_at = greatest(clock_timestamp(), old + 1ms)`: la cascada gana
--     siempre al reloj LWW del cliente sin romper 0011. Un push posterior de un
--     hijo con reloj viejo no resucita la fila; uno con reloj nuevo es una
--     resurrección explícita (permitida, igual que hoy).
--   * `last_writer = 'owner:event-delete'`: distingue la cascada de una edición
--     del cliente en la bitácora y en el pull.
--   * SECURITY DEFINER: el UPDATE del evento ya pasó por RLS (sólo el
--     propietario, o service_role, puede marcarlo). La función sólo escribe
--     `is_deleted = true` en los hijos del evento afectado, sin leer ni
--     modificar otros inquilinos, así que ejecutarse como el dueño de las
--     tablas no amplía el acceso de nadie.
--   * `updated_at` lo sigue fijando 0006: los hijos cascadados llegan a los
--     demás dispositivos como tombstones en el próximo pull.
--
-- Aditiva e idempotente. No modifica 0002..0027.

create or replace function public.cascade_event_soft_delete()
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
          set is_deleted = true,
              last_write_at = greatest(
                clock_timestamp(),
                coalesce(last_write_at, ''epoch''::timestamptz) + interval ''1 millisecond''
              ),
              last_writer = %L
        where event_id = $1
          and coalesce(is_deleted, false) = false',
      t, 'owner:event-delete'
    ) using new.id;
  end loop;

  return new;
end
$fn$;

drop trigger if exists trg_events_cascade_soft_delete on public.events;
create trigger trg_events_cascade_soft_delete
  after update on public.events
  for each row
  when (new.is_deleted and not coalesce(old.is_deleted, false))
  execute function public.cascade_event_soft_delete();

-- Las funciones de trigger no se invocan desde el cliente: mismo criterio que 0011.
revoke all on function public.cascade_event_soft_delete() from public;
grant execute on function public.cascade_event_soft_delete() to authenticated, service_role;
