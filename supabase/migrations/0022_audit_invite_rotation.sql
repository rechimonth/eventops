-- 0022_audit_invite_rotation.sql
-- HITO 67: la rotación de `invite_slug` deja un evento de auditoría EXPLÍCITO.
--
-- 0016 redacta `guests.invite_slug` del `diff` (es una capability: con el slug
-- cualquiera hace el RSVP público como ese invitado). Correcto para no filtrar
-- la credencial, pero tiene un efecto colateral: cuando el ÚNICO campo que
-- cambia es `invite_slug`, tras la redacción `old` y `new` quedan casi iguales
-- y la fila de auditoría ya no dice que se revocó un enlace. El organizador
-- (o un colaborador revisando la bitácora) ve un `UPDATE` indistinguible de un
-- cambio cualquiera, justo en la operación que invalida el enlace que ya envió.
--
-- Esta migración reemplaza `log_row_change()` para que un UPDATE de `guests`
-- que cambia `invite_slug` registre:
--   * `action = 'ROTATE'` (en vez de `'UPDATE'`), visible en la bitácora, y
--   * `diff.rotated = ['invite_slug']`, una marca que nombra QUÉ capability se
--     rotó sin incluir su valor.
--
-- Los valores siguen redactados por `redact_audit_row` (0016): el `diff` no
-- contiene ni el slug viejo ni el nuevo. El trigger sigue siendo
-- SECURITY DEFINER (los clientes no escriben `audit_logs`) y conserva el
-- enrutado de evento, la atribución de actor y el guard de borrado en cascada
-- de 0016. Aditivo e idempotente. No modifica 0002..0021 ni schema.sql.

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
  raw_old jsonb;
  raw_new jsonb;
  old_row jsonb;
  new_row jsonb;
  rotated boolean := false;
  diff jsonb;
begin
  if tg_table_name = 'events' then
    if tg_op = 'DELETE' then
      ev := old.id;
      row_id := old.id;
      raw_old := to_jsonb(old);
    elsif tg_op = 'UPDATE' then
      ev := new.id;
      row_id := new.id;
      raw_old := to_jsonb(old);
      raw_new := to_jsonb(new);
    else
      ev := new.id;
      row_id := new.id;
      raw_new := to_jsonb(new);
    end if;
  else
    if tg_op = 'DELETE' then
      ev := old.event_id;
      row_id := old.id;
      raw_old := to_jsonb(old);
    elsif tg_op = 'UPDATE' then
      ev := new.event_id;
      row_id := new.id;
      raw_old := to_jsonb(old);
      raw_new := to_jsonb(new);
    else
      ev := new.event_id;
      row_id := new.id;
      raw_new := to_jsonb(new);
    end if;
  end if;

  -- Detectar la rotación ANTES de redactar: después, `invite_slug` ya no está.
  if tg_table_name = 'guests' and tg_op = 'UPDATE' then
    rotated := (raw_old ->> 'invite_slug') is distinct from (raw_new ->> 'invite_slug');
  end if;

  old_row := public.redact_audit_row(tg_table_name, raw_old);
  new_row := public.redact_audit_row(tg_table_name, raw_new);

  diff := jsonb_build_object('old', old_row, 'new', new_row);
  if rotated then
    diff := diff || jsonb_build_object('rotated', jsonb_build_array('invite_slug'));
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
  values (ev, actor, case when rotated then 'ROTATE' else tg_op end, tg_table_name, row_id::text, diff);
  return null;
end;
$$;
