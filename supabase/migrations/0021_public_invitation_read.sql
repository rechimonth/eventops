-- 0021_public_invitation_read.sql
-- Capability-scoped read for a single guest invitation.
--
-- The public RSVP screen needs a small amount of event context. Do not expose
-- guests/providers tables to anon: this SECURITY DEFINER RPC returns a strict
-- allowlist for exactly one valid invite_slug.
--
-- Never add guest phone/dietary/slug, provider QR, budget, timeline or audit
-- fields to this return type.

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
as $function$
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
$function$;

revoke all on function public.guest_invitation_by_slug(text) from public;
revoke all on function public.guest_invitation_by_slug(text) from anon;
revoke all on function public.guest_invitation_by_slug(text) from authenticated;
grant execute on function public.guest_invitation_by_slug(text) to service_role;
