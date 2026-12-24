-- 0019_redact_audit_capabilities.sql
-- Audit logs are readable by event members. Never copy RSVP capabilities,
-- provider QR tokens or direct PII into the audit diff JSON.
-- Preserve the fact that a row changed without exposing its sensitive fields.

create or replace function public.redact_audit_row(p_entity text, p_row jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $fn$
  select case
    when p_row is null or p_row = 'null'::jsonb then p_row
    when p_entity = 'guests' then
      p_row - array['full_name', 'phone', 'dietary', 'invite_slug']
    when p_entity = 'providers' then
      p_row - array['phone', 'qr_token']
    when p_entity = 'events' then
      p_row - 'venue'
    else p_row
  end;
$fn$;

revoke all on function public.redact_audit_row(text, jsonb) from public, anon, authenticated;

-- Scrub existing diffs so historical capability values are no longer visible.
update public.audit_logs a
   set diff = jsonb_build_object(
     'old', public.redact_audit_row(a.entity, a.diff -> 'old'),
     'new', public.redact_audit_row(a.entity, a.diff -> 'new')
   )
 where a.diff is not null
   and a.entity in ('guests', 'providers', 'events');

-- Replace the generic trigger function. Keep the same event routing and actor
-- attribution; redact only the payload before it is persisted.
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
      old_row := public.redact_audit_row(tg_table_name, to_jsonb(old));
    elsif tg_op = 'UPDATE' then
      ev := new.id;
      row_id := new.id;
      old_row := public.redact_audit_row(tg_table_name, to_jsonb(old));
      new_row := public.redact_audit_row(tg_table_name, to_jsonb(new));
    else
      ev := new.id;
      row_id := new.id;
      new_row := public.redact_audit_row(tg_table_name, to_jsonb(new));
    end if;
  else
    if tg_op = 'DELETE' then
      ev := old.event_id;
      row_id := old.id;
      old_row := public.redact_audit_row(tg_table_name, to_jsonb(old));
    elsif tg_op = 'UPDATE' then
      ev := new.event_id;
      row_id := new.id;
      old_row := public.redact_audit_row(tg_table_name, to_jsonb(old));
      new_row := public.redact_audit_row(tg_table_name, to_jsonb(new));
    else
      ev := new.event_id;
      row_id := new.id;
      new_row := public.redact_audit_row(tg_table_name, to_jsonb(new));
    end if;
  end if;

  -- Event deleted in cascade: there is no parent row for audit FK.
  if ev is null or not exists (select 1 from public.events e where e.id = ev) then
    return null;
  end if;

  actor := coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub',
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    session_user
  );

  insert into public.audit_logs(event_id, actor, action, entity, entity_id, diff)
  values (
    ev,
    actor,
    tg_op,
    tg_table_name,
    row_id::text,
    jsonb_build_object('old', old_row, 'new', new_row)
  );
  return null;
end;
$$;

revoke all on function public.log_row_change() from public;
grant execute on function public.log_row_change() to authenticated, service_role;
