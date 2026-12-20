-- 0012_rsvp_public_write.sql
-- HITO 29: el RSVP público escribe por una función acotada y con reloj
-- monotónico, no por un UPDATE abierto del backend.
--
-- Problema: /rsvp (functions/server.ts) hacía un UPDATE directo con
-- `last_write_at = now()`. Si el invitado había editado su fila desde un
-- dispositivo con el reloj adelantado, el trigger LWW de 0011 descartaba el
-- RSVP: el endpoint devolvía 404 (0 filas actualizadas) y la confirmación del
-- invitado se perdía en silencio. Además el UPDATE no marcaba `last_writer`,
-- así que la UI no distinguía una confirmación pública de una edición local.
--
-- Fix: `rsvp_by_slug()` hace exactamente tres cosas sobre la fila del slug:
--   * valida el estado (confirmed/declined),
--   * fija `last_write_at = greatest(clock_timestamp(), last_write_at + 1ms)`
--     para que el RSVP gane siempre al reloj del cliente sin romper LWW
--     (una edición posterior con reloj mayor sigue ganando),
--   * marca `last_writer = 'public:rsvp'`.
-- No toca otras columnas ni resucita invitados borrados, y no actualiza
-- invitados de eventos borrados. Se ejecuta solo con service_role (el backend),
-- nunca desde la app ni con anon.
--
-- Aditivo e idempotente. No modifica 0002..0011.

create or replace function public.rsvp_by_slug(
  p_slug text,
  p_status text,
  p_dietary text default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  updated integer;
begin
  if p_slug is null or p_slug = '' then
    return 0;
  end if;

  if p_status is null or p_status not in ('confirmed', 'declined') then
    raise exception 'invalid rsvp status: %', p_status using errcode = '22023';
  end if;

  update public.guests g
     set rsvp_status = p_status,
         dietary = case
                     when p_dietary is null then g.dietary
                     else left(p_dietary, 200)
                   end,
         last_write_at = greatest(
           clock_timestamp(),
           coalesce(g.last_write_at, 'epoch'::timestamptz) + interval '1 millisecond'
         ),
         last_writer = 'public:rsvp'
   where g.invite_slug = p_slug
     and g.is_deleted = false
     and exists (
       select 1
         from public.events e
        where e.id = g.event_id
          and e.is_deleted = false
     );

  get diagnostics updated = row_count;
  return updated;
end
$fn$;

revoke all on function public.rsvp_by_slug(text, text, text) from public;
revoke all on function public.rsvp_by_slug(text, text, text) from anon;
revoke all on function public.rsvp_by_slug(text, text, text) from authenticated;
grant execute on function public.rsvp_by_slug(text, text, text) to service_role;
