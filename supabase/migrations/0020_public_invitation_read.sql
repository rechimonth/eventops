-- 0020_public_invitation_read.sql
-- HITO 61: lectura pública de una invitación por capability (slug).
--
-- Problema: la pantalla pública de RSVP necesita un poco de contexto del evento
-- (nombre, fecha, lugar, mesa) para mostrarse, pero `guests`/`events` no deben
-- abrirse a `anon`: el slug es la única capability y debe revelar exactamente
-- una invitación, sin exponer teléfono, dieta, slug, QR de proveedores,
-- presupuesto, timeline ni auditoría.
--
-- Fix: `guest_invitation_by_slug(slug)` es `SECURITY DEFINER` con una lista
-- blanca estricta de columnas y filtros de borrado lógico. Devuelve como mucho
-- una fila. Se ejecuta solo con service_role (el backend), nunca con anon ni
-- authenticated.
--
-- Aditivo e idempotente. No modifica 0002..0019.

create or replace function public.guest_invitation_by_slug(p_slug text)
returns table (
  guest_name text,
  event_name text,
  event_date timestamptz,
  venue text,
  table_id text,
  rsvp_status text
)
language sql
stable
security definer
set search_path = ''
as $fn$
  select
    g.full_name as guest_name,
    e.name as event_name,
    e.event_date,
    e.venue,
    g.table_id,
    g.rsvp_status
  from public.guests g
  join public.events e on e.id = g.event_id
  where p_slug is not null
    and p_slug ~ '^[A-Za-z0-9_-]{8,64}$'
    and g.invite_slug = p_slug
    and g.is_deleted = false
    and e.is_deleted = false
  limit 1;
$fn$;

revoke all on function public.guest_invitation_by_slug(text) from public;
revoke all on function public.guest_invitation_by_slug(text) from anon;
revoke all on function public.guest_invitation_by_slug(text) from authenticated;
grant execute on function public.guest_invitation_by_slug(text) to service_role;
