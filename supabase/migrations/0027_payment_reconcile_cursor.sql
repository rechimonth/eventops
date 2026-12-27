-- 0027_payment_reconcile_cursor.sql
-- HITO 83: la conciliación continúa donde quedó.
--
-- 0025/0026 dejaron la conciliación con un techo (`maxPayments`, 1000 filas) y
-- sin memoria entre corridas. Con un evento que supera ese techo, cada toque de
-- "Conciliar cobros" volvía a barrer exactamente el mismo tramo: los pagos del
-- final nunca entraban al libro y el aviso `truncated` se repetía para siempre.
--
-- El cursor vive en `private` por la misma razón que el libro de pagos: es un
-- detalle operativo del backend, sin superficie para la Data API. Los clientes
-- no lo leen ni lo escriben; las dos funciones son `security definer` y sólo
-- `service_role` puede ejecutarlas (el backend ya comprobó la pertenencia del
-- evento con el cliente del usuario y RLS antes de tocar el cursor).

create schema if not exists private;

create table if not exists private.payment_reconcile_cursors (
  -- La FK hace que un evento borrado no deje cursores huérfanos. Nota: el
  -- evento se borra por soft delete, así que esto sólo actúa en una purga real.
  event_id uuid primary key references public.events(id) on delete cascade,
  next_offset integer not null default 0 check (next_offset >= 0),
  -- Último `paging.total` informado por Mercado Pago; null si no lo informó.
  total integer check (total is null or total >= 0),
  updated_at timestamptz not null default clock_timestamp()
);

alter table private.payment_reconcile_cursors enable row level security;
-- Sin grants: el esquema `private` ya no expone la tabla (0026 sólo otorgó
-- USAGE a authenticated para la vista de pagos, no privilegios sobre tablas
-- nuevas). Se reafirma para que una migración futura no la abra por descuido.
revoke all on private.payment_reconcile_cursors
  from public, anon, authenticated, service_role;

-- Offset desde el que continuar el próximo barrido. Un evento sin cursor
-- empieza en 0 (comportamiento previo a este hito).
create or replace function public.payment_reconcile_cursor(p_event_id uuid)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, private
as $function$
begin
  if p_event_id is null then
    raise exception 'invalid event id' using errcode = '22023';
  end if;

  return coalesce(
    (select c.next_offset
       from private.payment_reconcile_cursors c
      where c.event_id = p_event_id),
    0
  );
end;
$function$;

-- Guarda (o reinicia) el cursor tras una corrida. `p_next_offset = 0` significa
-- "el próximo barrido empieza de nuevo", que es lo que se persiste cuando la
-- corrida llegó al final del listado.
create or replace function public.set_payment_reconcile_cursor(
  p_event_id uuid,
  p_next_offset integer,
  p_total integer default null
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, private, public
as $function$
begin
  if p_event_id is null then
    raise exception 'invalid event id' using errcode = '22023';
  end if;
  if p_next_offset is null or p_next_offset < 0 then
    raise exception 'invalid next offset' using errcode = '22023';
  end if;
  if p_total is not null and p_total < 0 then
    raise exception 'invalid total' using errcode = '22023';
  end if;
  -- Nunca se crea un cursor para un evento inexistente: un uuid inventado sólo
  -- acumularía filas basura.
  if not exists (select 1 from public.events e where e.id = p_event_id) then
    raise exception 'unknown event' using errcode = '23503';
  end if;

  insert into private.payment_reconcile_cursors (event_id, next_offset, total)
  values (p_event_id, p_next_offset, p_total)
  on conflict (event_id) do update
     set next_offset = excluded.next_offset,
         total = excluded.total,
         updated_at = clock_timestamp();
end;
$function$;

revoke all on function public.payment_reconcile_cursor(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.payment_reconcile_cursor(uuid) to service_role;

revoke all on function public.set_payment_reconcile_cursor(uuid, integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.set_payment_reconcile_cursor(uuid, integer, integer)
  to service_role;

comment on table private.payment_reconcile_cursors is
  'Offset del barrido de conciliación de Mercado Pago por evento (HITO 83).';
