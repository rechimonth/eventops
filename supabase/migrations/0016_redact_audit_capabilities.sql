-- 0016_redact_audit_capabilities.sql
-- HITO 57: la bitácora de auditoría no debe copiar capacidades ni PII directa.
--
-- 0008 generalizó `log_row_change()` y volcó la fila COMPLETA en `diff`. Pero
-- `diff` es legible por el propietario **y por los colaboradores** del evento
-- (0003/0010). Eso metía en la bitácora, en claro:
--   * `guests.invite_slug`   -> capacidad: con el slug cualquiera hace el RSVP
--                               público como ese invitado (0009/0012);
--   * `providers.qr_token`   -> capacidad: con el token se hace el check-in QR
--                               de ese proveedor (0019 del frontend);
--   * `guests.full_name/phone/dietary`, `providers.phone`, `events.venue`
--                            -> PII directa que un `staff` no necesita leer.
--
-- Consecuencia real: un `staff` (que no es dueño) podía leer la auditoría y
-- extraer el `invite_slug`/`qr_token` y actuar como invitado o proveedor. Es
-- una escalada de privilegio. Esta migración:
--   1. crea `redact_audit_row(entity, row)` (pura, IMMUTABLE) que quita sólo
--      esos campos y deja intacto el resto (la fila sigue siendo auditable);
--   2. sanea los `diff` históricos ya persistidos (scrub de capacidades);
--   3. reemplaza `log_row_change()` para redactar ANTES de insertar.
--
-- El trigger sigue siendo SECURITY DEFINER (los clientes no escriben
-- `audit_logs`); `redact_audit_row` no se expone a `anon`/`authenticated`.
--
-- Aditivo e idempotente. No modifica 0002..0015 ni schema.sql.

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

-- Sólo el trigger (SECURITY DEFINER, corre como el dueño) debe poder llamarla.
revoke all on function public.redact_audit_row(text, jsonb) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.redact_audit_row(text, jsonb) from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on function public.redact_audit_row(text, jsonb) from authenticated';
  end if;
end $$;

-- Scrub histórico: los diffs ya guardados conservan la capacidad en claro.
-- Redactar dos veces es idempotente (los campos ya no están).
update public.audit_logs a
   set diff = jsonb_build_object(
     'old', public.redact_audit_row(a.entity, a.diff -> 'old'),
     'new', public.redact_audit_row(a.entity, a.diff -> 'new')
   )
 where a.diff is not null
   and a.entity in ('guests', 'providers', 'events');

-- Reemplaza el trigger: mismo enrutado de evento y misma atribución de actor;
-- sólo se redacta la carga útil antes de persistirla.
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
