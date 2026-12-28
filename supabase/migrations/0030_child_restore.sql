-- 0030_child_restore.sql
-- HITO 90: recuperar un hijo borrado por error (invitado, proveedor, ítem de
-- presupuesto o nodo del cronograma).
--
-- 0028/0029 cubrieron el evento raíz: borrarlo cascadea a sus hijos y
-- restaurarlo los revive. Pero el borrado POR FILA (`deleteRecord('guests', …)`
-- y hermanos, que la UI expone en cada lista) seguía siendo irreversible: el
-- dispositivo destruye su copia local al empujar el tombstone y el pull la
-- aplica como `deleted`. Un organizador que tocaba "Borrar" en el invitado
-- equivocado perdía el registro para siempre.
--
-- `restore_child(p_event_id, p_table, p_id)`:
--   * SECURITY INVOKER: corre con el rol y el RLS del llamante. La política de
--     UPDATE de 0003 (dueño) o 0010 (owner/manager del evento) decide sola:
--     quien no puede editar el registro recibe 0 filas, no un error.
--   * `p_table` va por lista blanca y se interpola con `%I`: no hay SQL
--     dinámico a partir de texto libre. Una tabla fuera de la lista es un error
--     de programación (22023), no un 0 silencioso.
--   * El padre tiene que estar VIVO y visible: no se restaura un hijo dentro de
--     un evento borrado (la cascada inversa de 0029 es la que decide eso).
--   * `id = p_id AND event_id = p_event_id`: un registro de otro evento no
--     coincide, y el RLS de UPDATE lo bloquea igual antes de escribir.
--   * Reloj LWW del SERVIDOR: `greatest(clock_timestamp(), old + 1ms)` para que
--     0011 acepte la resurrección aunque el reloj del móvil esté atrasado.
--   * `updated_at` lo sigue fijando 0006, así que el registro restaurado llega
--     a los demás dispositivos en el próximo pull.
--
-- Aditiva e idempotente. No modifica 0002..0029.

create or replace function public.restore_child(
  p_event_id uuid,
  p_table text,
  p_id uuid
)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $fn$
declare
  restored integer;
begin
  if p_table is null
     or p_table not in ('guests', 'providers', 'budget_items', 'timeline_nodes') then
    raise exception 'restore_child: tabla no restaurable: %', coalesce(p_table, 'null')
      using errcode = '22023';
  end if;

  if p_event_id is null or p_id is null then
    return 0;
  end if;

  -- Padre vivo y visible para el llamante (el SELECT también pasa por RLS).
  if not exists (
    select 1
      from public.events e
     where e.id = p_event_id
       and coalesce(e.is_deleted, false) = false
  ) then
    return 0;
  end if;

  execute format(
    'update public.%I
        set is_deleted = false,
            last_write_at = greatest(
              clock_timestamp(),
              coalesce(last_write_at, ''epoch''::timestamptz) + interval ''1 millisecond''
            ),
            last_writer = %L
      where id = $1
        and event_id = $2
        and coalesce(is_deleted, false) = true',
    p_table, 'client:child-restore'
  ) using p_id, p_event_id;

  get diagnostics restored = row_count;
  return restored;
end
$fn$;

revoke all on function public.restore_child(uuid, text, uuid) from public;
grant execute on function public.restore_child(uuid, text, uuid) to authenticated, service_role;

-- La papelera de hijos filtra `event_id = … and is_deleted` y ordena por
-- `updated_at desc`. Los índices de 0004/0007 son parciales sobre filas vivas,
-- así que no sirven acá.
create index if not exists idx_guests_child_trash
  on public.guests (event_id, updated_at desc) where is_deleted;
create index if not exists idx_providers_child_trash
  on public.providers (event_id, updated_at desc) where is_deleted;
create index if not exists idx_budget_items_child_trash
  on public.budget_items (event_id, updated_at desc) where is_deleted;
create index if not exists idx_timeline_nodes_child_trash
  on public.timeline_nodes (event_id, updated_at desc) where is_deleted;
