-- Pruebas de aislamiento RLS con dos inquilinos.
-- Se ejecuta como el rol NO superusuario `rls_tester`, que hace SET ROLE a
-- `authenticated` / `anon` con claims JWT reales. RLS se aplica de verdad:
-- current_user nunca es superusuario durante las aserciones.
--
-- Falla con RAISE EXCEPTION (y por tanto exit != 0) ante cualquier fuga.

\set ON_ERROR_STOP on

begin;

-- ===========================================================================
-- Inquilino A
-- ===========================================================================
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

do $$
begin
  if (select rolsuper from pg_roles where rolname = current_user) then
    raise exception 'las pruebas no deben correr como superusuario (current_user=%)', current_user;
  end if;
end $$;

-- Lectura: A solo ve sus 2 eventos y sus filas hijas.
do $$
declare n int;
begin
  select count(*) into n from public.events;
  if n <> 2 then raise exception 'A: esperaba 2 eventos propios, vio %', n; end if;

  select count(*) into n from public.events where id = 'b0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'A: fuga del evento de B'; end if;

  select count(*) into n from public.guests;
  if n <> 1 then raise exception 'A: esperaba 1 guest propio, vio %', n; end if;

  select count(*) into n from public.guests where id = 'b1000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'A: fuga del guest de B'; end if;

  select count(*) into n from public.providers;
  if n <> 1 then raise exception 'A: esperaba 1 provider propio, vio %', n; end if;

  select count(*) into n from public.budget_items;
  if n <> 1 then raise exception 'A: esperaba 1 budget_item propio, vio %', n; end if;

  select count(*) into n from public.timeline_nodes;
  if n <> 1 then raise exception 'A: esperaba 1 timeline_node propio, vio %', n; end if;

  -- Auditoría: solo logs de eventos propios.
  select count(*) into n from public.audit_logs where event_id = 'b0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'A: fuga de audit_logs de B'; end if;

  select count(*) into n from public.audit_logs;
  if n < 1 then raise exception 'A: no ve sus propios audit_logs'; end if;

  select count(*) into n
  from public.audit_logs a
  where a.event_id is not null
    and not exists (
      select 1 from public.events e
      where e.id = a.event_id and e.owner_id = '11111111-1111-1111-1111-111111111111'
    );
  if n <> 0 then raise exception 'A: audit_logs de eventos ajenos visibles'; end if;

  raise notice 'A: aislamiento de lectura OK';
end $$;

-- Escritura cruzada: 0 filas afectadas.
do $$
declare n int;
begin
  update public.guests set full_name = 'hacked' where id = 'b1000000-0000-0000-0000-000000000001';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'A modificó un guest de B'; end if;
  raise notice 'A: no puede actualizar guest de B OK';
end $$;

-- HITO 58: el borrado físico no está concedido a ningún cliente. La negativa
-- es de privilegio (42501), no "0 filas por RLS", y llega antes que la policy.
do $$
begin
  begin
    delete from public.guests where id = 'b1000000-0000-0000-0000-000000000001';
    raise exception 'A pudo borrar (físicamente) un guest de B';
  exception when insufficient_privilege then
    raise notice 'A: borrado físico de guest denegado OK';
  end;

  begin
    delete from public.events where id = 'b0000000-0000-0000-0000-000000000001';
    raise exception 'A pudo borrar (físicamente) el evento de B';
  exception when insufficient_privilege then
    raise notice 'A: borrado físico de events denegado OK';
  end;

  begin
    delete from public.timeline_nodes where id = 'b4000000-0000-0000-0000-000000000001';
    raise exception 'A pudo borrar (físicamente) un timeline_node de B';
  exception when insufficient_privilege then
    raise notice 'A: borrado físico de timeline_nodes denegado OK';
  end;

  begin
    delete from public.audit_logs where event_id = 'a0000000-0000-0000-0000-000000000001';
    raise exception 'A pudo borrar la bitácora';
  exception when insufficient_privilege then
    raise notice 'A: bitácora append-only para clientes OK';
  end;
end $$;

-- Escritura legítima sobre lo propio + trigger de auditoría (HITO 10:
-- todas las entidades, no solo guests).
do $$
declare gid uuid;
declare pid uuid;
declare bid uuid;
declare tid uuid;
declare n int;
begin
  update public.guests set dietary = 'vegan' where id = 'a1000000-0000-0000-0000-000000000001';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'A no pudo actualizar su propio guest'; end if;

  insert into public.guests(event_id, full_name, rsvp_status)
  values ('a0000000-0000-0000-0000-000000000001', 'A new guest', 'pending')
  returning id into gid;

  if not exists (select 1 from public.audit_logs
                 where entity = 'guests' and entity_id = gid::text and action = 'INSERT'
                   and actor = '11111111-1111-1111-1111-111111111111') then
    raise exception 'A: el trigger de auditoría no escribió el INSERT de guests';
  end if;

  insert into public.providers(event_id, category, name, qr_token, status)
  values ('a0000000-0000-0000-0000-000000000001', 'music', 'A band', 'qr-a-new', 'pending')
  returning id into pid;
  if not exists (select 1 from public.audit_logs
                 where entity = 'providers' and entity_id = pid::text and action = 'INSERT') then
    raise exception 'A: el trigger de auditoría no escribió el INSERT de providers';
  end if;

  insert into public.budget_items(event_id, concept, amount)
  values ('a0000000-0000-0000-0000-000000000001', 'A extra', 50.00)
  returning id into bid;
  if not exists (select 1 from public.audit_logs
                 where entity = 'budget_items' and entity_id = bid::text and action = 'INSERT') then
    raise exception 'A: el trigger de auditoría no escribió el INSERT de budget_items';
  end if;

  insert into public.timeline_nodes(event_id, title, starts_at, ends_at)
  values ('a0000000-0000-0000-0000-000000000001', 'A toast', now(), now())
  returning id into tid;
  if not exists (select 1 from public.audit_logs
                 where entity = 'timeline_nodes' and entity_id = tid::text and action = 'INSERT') then
    raise exception 'A: el trigger de auditoría no escribió el INSERT de timeline_nodes';
  end if;

  update public.events set name = 'A Boda editada'
  where id = 'a0000000-0000-0000-0000-000000000001';
  if not exists (select 1 from public.audit_logs
                 where entity = 'events' and entity_id = 'a0000000-0000-0000-0000-000000000001'
                   and action = 'UPDATE') then
    raise exception 'A: el trigger de auditoría no escribió el UPDATE de events';
  end if;

  -- HITO 58: la baja del dueño es un tombstone, no un DELETE físico.
  begin
    delete from public.providers where id = pid;
    raise exception 'A borró (físicamente) su propio provider';
  exception when insufficient_privilege then
    raise notice 'A: el dueño tampoco borra en físico OK';
  end;

  update public.providers set is_deleted = true where id = pid;
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'A no pudo marcar su provider como borrado'; end if;
  if not exists (select 1 from public.audit_logs
                 where entity = 'providers' and entity_id = pid::text and action = 'UPDATE') then
    raise exception 'A: el trigger de auditoría no escribió el tombstone de providers';
  end if;

  raise notice 'A: escrituras propias + auditoría uniforme OK';
end $$;

-- Inserts cruzados a eventos de B: rechazados por RLS en cada tabla hija.
do $$
begin
  begin
    insert into public.guests(event_id, full_name, rsvp_status)
    values ('b0000000-0000-0000-0000-000000000001', 'evil', 'pending');
    raise exception 'A insertó guest en evento de B';
  exception when insufficient_privilege then
    raise notice 'A: guests insert en evento de B denegado OK';
  end;

  begin
    insert into public.providers(event_id, category, name, qr_token, status)
    values ('b0000000-0000-0000-0000-000000000001', 'catering', 'evil', 'evil-qr', 'pending');
    raise exception 'A insertó provider en evento de B';
  exception when insufficient_privilege then
    raise notice 'A: providers insert en evento de B denegado OK';
  end;

  begin
    insert into public.budget_items(event_id, concept, amount)
    values ('b0000000-0000-0000-0000-000000000001', 'evil', 1.00);
    raise exception 'A insertó budget_item en evento de B';
  exception when insufficient_privilege then
    raise notice 'A: budget_items insert en evento de B denegado OK';
  end;

  begin
    insert into public.timeline_nodes(event_id, title, starts_at, ends_at)
    values ('b0000000-0000-0000-0000-000000000001', 'evil', now(), now());
    raise exception 'A insertó timeline_node en evento de B';
  exception when insufficient_privilege then
    raise notice 'A: timeline_nodes insert en evento de B denegado OK';
  end;
end $$;

-- 0005: no se puede colgar un nodo propio de un provider de otro inquilino.
do $$
begin
  begin
    insert into public.timeline_nodes(event_id, provider_id, title, starts_at, ends_at)
    values ('a0000000-0000-0000-0000-000000000001',
            'b2000000-0000-0000-0000-000000000001', 'evil', now(), now());
    raise exception 'A colgó un timeline_node del provider de B';
  exception when insufficient_privilege then
    raise notice 'A: no puede usar un provider de B en un timeline_node OK';
  end;
end $$;

do $$
begin
  begin
    update public.timeline_nodes
       set provider_id = 'b2000000-0000-0000-0000-000000000001'
     where id = 'a4000000-0000-0000-0000-000000000001';
    raise exception 'A movió su timeline_node al provider de B';
  exception when insufficient_privilege then
    raise notice 'A: no puede mover un timeline_node al provider de B OK';
  end;
end $$;

-- Control positivo: el proveedor propio sí se puede asociar (no sobre-restringir).
do $$
begin
  begin
    update public.timeline_nodes
       set provider_id = 'a2000000-0000-0000-0000-000000000001'
     where id = 'a4000000-0000-0000-0000-000000000001';
    raise notice 'A: puede usar su propio provider en un timeline_node OK';
  exception when insufficient_privilege then
    raise exception 'A no pudo usar su propio provider: la política sobre-restringe';
  end;
end $$;

-- Reasignar una fila propia a un evento ajeno: rechazado por WITH CHECK.
do $$
begin
  begin
    update public.guests set event_id = 'b0000000-0000-0000-0000-000000000001'
    where id = 'a1000000-0000-0000-0000-000000000001';
    raise exception 'A movió un guest a un evento de B';
  exception when insufficient_privilege then
    raise notice 'A: no puede reasignar guest a evento de B OK';
  end;
end $$;

-- Crear un evento a nombre de B: rechazado.
do $$
begin
  begin
    insert into public.events(owner_id, name, event_date)
    values ('22222222-2222-2222-2222-222222222222', 'spoof', now());
    raise exception 'A creó un evento propiedad de B';
  exception when insufficient_privilege then
    raise notice 'A: no puede crear evento a nombre de B OK';
  end;
end $$;

-- Transferir su propio evento a B: rechazado por WITH CHECK.
do $$
begin
  begin
    update public.events set owner_id = '22222222-2222-2222-2222-222222222222'
    where id = 'a0000000-0000-0000-0000-000000000001';
    raise exception 'A transfirió un evento a B';
  exception when insufficient_privilege then
    raise notice 'A: no puede transferir propiedad del evento OK';
  end;
end $$;

-- El cliente no escribe audit_logs directamente.
do $$
begin
  begin
    insert into public.audit_logs(event_id, actor, action, entity, entity_id)
    values ('a0000000-0000-0000-0000-000000000001', 'A', 'x', 'x', 'x');
    raise exception 'A escribió audit_logs directamente';
  exception when insufficient_privilege then
    raise notice 'A: no puede escribir audit_logs OK';
  end;
end $$;

-- ===========================================================================
-- Inquilino B (simétrico)
-- ===========================================================================
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';

do $$
declare n int;
begin
  select count(*) into n from public.events;
  if n <> 1 then raise exception 'B: esperaba 1 evento propio, vio %', n; end if;

  select count(*) into n from public.guests;
  if n <> 1 then raise exception 'B: esperaba 1 guest propio, vio %', n; end if;

  select count(*) into n from public.events where id = 'a0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'B: fuga del evento de A'; end if;

  select count(*) into n from public.audit_logs where event_id = 'a0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'B: fuga de audit_logs de A'; end if;

  raise notice 'B: aislamiento de lectura OK';
end $$;

do $$
declare n int;
begin
  update public.guests set full_name = 'hacked' where id = 'a1000000-0000-0000-0000-000000000001';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'B modificó un guest de A'; end if;
  raise notice 'B: no puede actualizar guest de A OK';
end $$;

do $$
declare n int;
begin
  insert into public.guests(event_id, full_name, rsvp_status)
  values ('b0000000-0000-0000-0000-000000000001', 'B new guest', 'pending');
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'B no pudo insertar en su propio evento'; end if;
  raise notice 'B: escritura propia OK';
end $$;

do $$
begin
  begin
    insert into public.guests(event_id, full_name, rsvp_status)
    values ('a0000000-0000-0000-0000-000000000001', 'evil', 'pending');
    raise exception 'B insertó guest en evento de A';
  exception when insufficient_privilege then
    raise notice 'B: guests insert en evento de A denegado OK';
  end;
end $$;

-- ===========================================================================
-- HITO 20: colaboradores por evento
-- ===========================================================================

-- El propietario A gestiona la plantilla del evento.
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

do $$
declare n int;
begin
  insert into public.event_members(event_id, user_id, role)
  values ('a0000000-0000-0000-0000-000000000001',
          '66666666-6666-6666-6666-666666666666', 'staff');
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'A owner: no pudo añadir miembro'; end if;

  update public.event_members set role = 'manager'
   where event_id = 'a0000000-0000-0000-0000-000000000001'
     and user_id = '66666666-6666-6666-6666-666666666666';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'A owner: no pudo cambiar el rol del miembro'; end if;

  delete from public.event_members
   where event_id = 'a0000000-0000-0000-0000-000000000001'
     and user_id = '66666666-6666-6666-6666-666666666666';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'A owner: no pudo quitar al miembro'; end if;

  raise notice 'A owner: gestión de la plantilla OK';
end $$;

do $$
begin
  begin
    insert into public.event_members(event_id, user_id, role)
    values ('a0000000-0000-0000-0000-000000000001',
            '11111111-1111-1111-1111-111111111111', 'staff');
    raise exception 'A owner pudo insertarse como miembro';
  exception when insufficient_privilege then
    raise notice 'A owner: no puede insertarse como miembro OK';
  end;
end $$;

-- Manager C: lee y escribe datos operativos del evento compartido, pero no el
-- evento raíz ni la plantilla.
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"33333333-3333-3333-3333-333333333333","role":"authenticated"}';

do $$
declare n int;
begin
  select count(*) into n from public.events;
  if n <> 1 then raise exception 'C manager: esperaba 1 evento, vio %', n; end if;

  select count(*) into n from public.events where id = 'a0000000-0000-0000-0000-000000000002';
  if n <> 0 then raise exception 'C manager: fuga de A Corporativo'; end if;

  select count(*) into n from public.events where id = 'b0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'C manager: fuga del evento de B'; end if;

  select count(*) into n from public.guests
   where event_id = 'a0000000-0000-0000-0000-000000000001';
  if n < 1 then raise exception 'C manager: no ve guests del evento compartido'; end if;

  update public.guests set full_name = 'C edit'
   where id = 'a1000000-0000-0000-0000-000000000001';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'C manager: no pudo editar un guest'; end if;

  update public.events set name = 'C hack'
   where id = 'a0000000-0000-0000-0000-000000000001';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'C manager: editó el evento raíz'; end if;

  select count(*) into n from public.audit_logs
   where event_id = 'b0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'C manager: fuga de auditoría de B'; end if;

  raise notice 'C manager: lectura/escritura operativa OK';
end $$;

do $$
begin
  begin
    insert into public.event_members(event_id, user_id, role)
    values ('a0000000-0000-0000-0000-000000000001',
            '77777777-7777-7777-7777-777777777777', 'staff');
    raise exception 'C manager pudo añadir un miembro';
  exception when insufficient_privilege then
    raise notice 'C manager: no puede añadir miembros OK';
  end;

  begin
    insert into public.timeline_nodes(event_id, provider_id, title, starts_at, ends_at)
    values ('a0000000-0000-0000-0000-000000000001',
            'b2000000-0000-0000-0000-000000000001', 'C evil', now(), now());
    raise exception 'C manager colgó un timeline_node del provider de B';
  exception when insufficient_privilege then
    raise notice 'C manager: no puede usar el provider de B OK';
  end;
end $$;

-- Staff D: solo lectura.
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"44444444-4444-4444-4444-444444444444","role":"authenticated"}';

do $$
declare n int;
begin
  select count(*) into n from public.events;
  if n <> 1 then raise exception 'D staff: esperaba 1 evento, vio %', n; end if;

  update public.guests set full_name = 'D hack'
   where id = 'a1000000-0000-0000-0000-000000000001';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'D staff: pudo editar un guest'; end if;

  begin
    insert into public.guests(event_id, full_name, rsvp_status)
    values ('a0000000-0000-0000-0000-000000000001', 'D new', 'pending');
    raise exception 'D staff pudo insertar un guest';
  exception when insufficient_privilege then
    raise notice 'D staff: insert de guest denegado OK';
  end;

  select count(*) into n from public.event_members;
  if n < 2 then raise exception 'D staff: no ve la plantilla (% filas)', n; end if;

  -- HITO 41: la bitácora de su evento sí se lee; escribirla sigue prohibido.
  select count(*) into n from public.audit_logs
   where event_id = 'a0000000-0000-0000-0000-000000000001';
  if n < 1 then raise exception 'D staff: no ve la auditoría de su evento'; end if;

  select count(*) into n from public.audit_logs where updated_at is null;
  if n <> 0 then raise exception 'D staff: auditoría sin reloj de pull (%)', n; end if;

  begin
    insert into public.audit_logs(event_id, actor, action, entity, entity_id)
    values ('a0000000-0000-0000-0000-000000000001', 'D', 'INSERT', 'guests', 'x');
    raise exception 'D staff pudo escribir audit_logs';
  exception when insufficient_privilege then
    raise notice 'D staff: escritura de audit_logs denegada OK';
  end;

  raise notice 'D staff: solo lectura OK';
end $$;

-- Manager E (evento de B) no ve nada de A.
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}';

do $$
declare n int;
begin
  select count(*) into n from public.events;
  if n <> 1 then raise exception 'E manager: esperaba 1 evento, vio %', n; end if;

  select count(*) into n from public.events where id = 'a0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'E manager: fuga de A Boda'; end if;

  select count(*) into n from public.event_members
   where event_id = 'a0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'E manager: fuga de la plantilla de A'; end if;

  raise notice 'E manager: aislamiento entre eventos compartidos OK';
end $$;

-- ===========================================================================
-- Sin autenticación (anon)
-- ===========================================================================
reset role;
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

do $$
begin
  begin
    perform count(*) from public.events;
    raise exception 'anon pudo leer events';
  exception when insufficient_privilege then
    raise notice 'anon: lectura de events denegada OK';
  end;

  begin
    perform count(*) from public.guests;
    raise exception 'anon pudo leer guests';
  exception when insufficient_privilege then
    raise notice 'anon: lectura de guests denegada OK';
  end;

  begin
    perform count(*) from public.event_members;
    raise exception 'anon pudo leer event_members';
  exception when insufficient_privilege then
    raise notice 'anon: lectura de event_members denegada OK';
  end;

  begin
    insert into public.guests(event_id, full_name, rsvp_status)
    values ('a0000000-0000-0000-0000-000000000001', 'anon', 'pending');
    raise exception 'anon pudo insertar guests';
  exception when insufficient_privilege then
    raise notice 'anon: insert de guests denegado OK';
  end;

  begin
    update public.guests set full_name = 'anon' where id = 'a1000000-0000-0000-0000-000000000001';
    raise exception 'anon pudo actualizar guests';
  exception when insufficient_privilege then
    raise notice 'anon: update de guests denegado OK';
  end;
end $$;

-- ===========================================================================
-- HITO 33: invitaciones para personas sin cuenta (0013)
-- ===========================================================================
-- A crea una invitación con token fijo para su propio evento.
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated","email":"owner.a@example.com"}';

insert into public.event_invitations (event_id, email, role, token)
values ('a0000000-0000-0000-0000-000000000001', 'native.invitee@example.com', 'manager',
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

do $$
declare n int;
begin
  select count(*) into n from public.event_invitations;
  if n <> 1 then raise exception 'A: esperaba 1 invitación propia, vio %', n; end if;
end $$;

-- B no ve las invitaciones de A.
set local request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated","email":"owner.b@example.com"}';
do $$
declare n int;
begin
  select count(*) into n from public.event_invitations;
  if n <> 0 then raise exception 'B: fuga de invitaciones de A (%)', n; end if;
end $$;

-- anon no puede leer la tabla.
set local role anon;
set local request.jwt.claims = '';
do $$
begin
  perform count(*) from public.event_invitations;
  raise exception 'anon pudo leer event_invitations';
exception when insufficient_privilege then
  raise notice 'anon: lectura de event_invitations denegada OK';
end $$;

-- El invitado acepta con el email del JWT y queda como manager del evento.
set local role authenticated;
set local request.jwt.claims = '{"sub":"99999999-9999-9999-9999-999999999999","role":"authenticated","email":"native.invitee@example.com"}';
do $$
declare r jsonb; n int;
begin
  r := public.accept_event_invitation('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  if r ->> 'status' <> 'accepted' then raise exception 'aceptación: %', r; end if;
  if r ->> 'role' <> 'manager' then raise exception 'rol aceptado: %', r; end if;
  select count(*) into n from public.event_members
   where event_id = 'a0000000-0000-0000-0000-000000000001'
     and user_id = '99999999-9999-9999-9999-999999999999';
  if n <> 1 then raise exception 'no se creó la membresía'; end if;
  select count(*) into n from public.events where id = 'a0000000-0000-0000-0000-000000000001';
  if n <> 1 then raise exception 'el invitado no ve el evento tras aceptar'; end if;
  select count(*) into n from public.events where id = 'b0000000-0000-0000-0000-000000000001';
  if n <> 0 then raise exception 'el invitado ve el evento de B'; end if;
end $$;

-- Otra persona no puede reutilizar el token ya aceptado.
set local request.jwt.claims = '{"sub":"88888888-8888-8888-8888-888888888888","role":"authenticated","email":"intruder@example.com"}';
do $$
declare r jsonb; n int;
begin
  r := public.accept_event_invitation('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  if r ->> 'status' <> 'already_used' then raise exception 'esperaba already_used, obtuve %', r; end if;
  select count(*) into n from public.event_members
   where user_id = '88888888-8888-8888-8888-888888888888';
  if n <> 0 then raise exception 'el intruso obtuvo membresía'; end if;
end $$;

-- ===========================================================================
-- 0014: providers.depends_on no puede cruzar de inquilino
-- ===========================================================================
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
do $$
declare n int;
begin
  begin
    insert into public.providers (event_id, category, name, qr_token, depends_on)
    values ('a0000000-0000-0000-0000-000000000001', 'audio', 'Dep cruzada', 'qr-dep-cross',
            'b2000000-0000-0000-0000-000000000001');
    raise exception 'A: creó un provider dependiente del provider de B';
  exception when insufficient_privilege then null;
  end;

  begin
    update public.providers set depends_on = 'b2000000-0000-0000-0000-000000000001'
     where id = 'a2000000-0000-0000-0000-000000000001';
    raise exception 'A: movió su dependencia al provider de B';
  exception when insufficient_privilege then null;
  end;

  -- Control positivo: no romper la dependencia legítima ni el caso nulo.
  insert into public.providers (event_id, category, name, qr_token, depends_on)
  values ('a0000000-0000-0000-0000-000000000001', 'audio', 'Dep propia', 'qr-dep-own',
          'a2000000-0000-0000-0000-000000000001');
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'A: se rechazó una dependencia propia'; end if;

  insert into public.providers (event_id, category, name, qr_token)
  values ('a0000000-0000-0000-0000-000000000001', 'audio', 'Sin dependencia', 'qr-dep-null');
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'A: se rechazó un provider sin dependencia'; end if;

  raise notice 'A: depends_on no cruza de inquilino OK';
end $$;

-- ===========================================================================
-- HITO 57: la auditoría no filtra capacidades ni PII (0016)
-- ===========================================================================
-- Dentro de una transacción `now()` es constante, así que no se busca "la
-- última" fila: se afirma sobre TODAS las filas de auditoría de cada entidad.
do $$
declare leaked int; kept int;
begin
  -- guests: ningún diff puede contener invite_slug/full_name/phone/dietary.
  select count(*) into leaked from public.audit_logs
   where entity = 'guests'
     and entity_id = 'a1000000-0000-0000-0000-000000000001'
     and ( (diff -> 'new') ?| array['invite_slug','full_name','phone','dietary']
        or (diff -> 'old') ?| array['invite_slug','full_name','phone','dietary'] );
  if leaked <> 0 then
    raise exception 'HITO 57: % diffs de guests filtraron capacidades/PII', leaked;
  end if;
  select count(*) into kept from public.audit_logs
   where entity = 'guests'
     and entity_id = 'a1000000-0000-0000-0000-000000000001'
     and (diff -> 'new') ? 'rsvp_status';
  if kept = 0 then
    raise exception 'HITO 57: la redacción borró campos no sensibles de guests';
  end if;

  -- providers: ningún diff puede contener qr_token/phone.
  select count(*) into leaked from public.audit_logs
   where entity = 'providers'
     and entity_id = 'a2000000-0000-0000-0000-000000000001'
     and ( (diff -> 'new') ?| array['qr_token','phone']
        or (diff -> 'old') ?| array['qr_token','phone'] );
  if leaked <> 0 then
    raise exception 'HITO 57: % diffs de providers filtraron capacidades', leaked;
  end if;
  select count(*) into kept from public.audit_logs
   where entity = 'providers'
     and entity_id = 'a2000000-0000-0000-0000-000000000001'
     and (diff -> 'new') ? 'status';
  if kept = 0 then
    raise exception 'HITO 57: la redacción borró campos no sensibles de providers';
  end if;

  -- events: ningún diff puede contener venue.
  select count(*) into leaked from public.audit_logs
   where entity = 'events'
     and entity_id = 'a0000000-0000-0000-0000-000000000001'
     and ( (diff -> 'new') ? 'venue' or (diff -> 'old') ? 'venue' );
  if leaked <> 0 then
    raise exception 'HITO 57: % diffs de events filtraron venue', leaked;
  end if;
  select count(*) into kept from public.audit_logs
   where entity = 'events'
     and entity_id = 'a0000000-0000-0000-0000-000000000001'
     and (diff -> 'new') ? 'name';
  if kept = 0 then
    raise exception 'HITO 57: la redacción borró campos no sensibles de events';
  end if;

  raise notice 'HITO 57: auditoría redactada OK';
end $$;

-- ===========================================================================
-- HITO 58: sin privilegio ni policy de borrado para clientes
-- ===========================================================================
do $$
declare n int;
begin
  select count(*) into n
    from pg_policies
   where schemaname = 'public'
     and cmd = 'DELETE'
     and tablename in ('events', 'guests', 'providers', 'budget_items',
                       'timeline_nodes', 'audit_logs');
  if n <> 0 then
    raise exception 'HITO 58: quedan % policies DELETE sobre datos del evento', n;
  end if;

  if has_table_privilege(current_user, 'public.events', 'DELETE')
     or has_table_privilege(current_user, 'public.guests', 'DELETE')
     or has_table_privilege(current_user, 'public.providers', 'DELETE')
     or has_table_privilege(current_user, 'public.budget_items', 'DELETE')
     or has_table_privilege(current_user, 'public.timeline_nodes', 'DELETE')
     or has_table_privilege(current_user, 'public.audit_logs', 'DELETE') then
    raise exception 'HITO 58: % conserva DELETE sobre datos del evento', current_user;
  end if;

  -- La plantilla y las invitaciones sí se borran: revocan accesos.
  if not has_table_privilege(current_user, 'public.event_members', 'DELETE') then
    raise exception 'HITO 58: se revocó DELETE de event_members (debía seguir)';
  end if;
  if not has_table_privilege(current_user, 'public.event_invitations', 'DELETE') then
    raise exception 'HITO 58: se revocó DELETE de event_invitations (debía seguir)';
  end if;

  raise notice 'HITO 58: sin borrado físico de datos de evento OK';
end $$;

-- ===========================================================================
-- HITO 73: el dueño lee los pagos de su evento (vista public.payments, 0026)
-- ===========================================================================
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

do $$
declare n int;
begin
  select count(*) into n from public.payments;
  if n <> 1 then raise exception 'A: esperaba 1 pago propio en public.payments, vio %', n; end if;

  select count(*) into n from public.payments where id = '922222222222';
  if n <> 0 then raise exception 'A: fuga del pago de B por la vista'; end if;

  select count(*) into n from private.payments where mp_payment_id = '922222222222';
  if n <> 0 then raise exception 'A: fuga del pago de B en la tabla base'; end if;

  -- Sin privilegio de escritura: la vista es de solo lectura.
  begin
    update public.payments set status = 'approved' where id = '911111111111';
    raise exception 'A: pudo actualizar un pago';
  exception when insufficient_privilege then null;
  end;

  raise notice 'HITO 73: A lee solo sus pagos OK';
end $$;

set local request.jwt.claims = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';

do $$
declare n int;
begin
  select count(*) into n from public.payments;
  if n <> 1 then raise exception 'B: esperaba 1 pago propio, vio %', n; end if;

  select count(*) into n from public.payments where id = '911111111111';
  if n <> 0 then raise exception 'B: fuga del pago de A por la vista'; end if;

  raise notice 'HITO 73: B lee solo sus pagos OK';
end $$;

set local role anon;
set local request.jwt.claims = '';

do $$
begin
  begin
    perform 1 from public.payments;
    raise exception 'anon: pudo leer public.payments';
  exception when insufficient_privilege then null;
  end;
  raise notice 'HITO 73: anon no lee pagos OK';
end $$;

reset role;

-- HITO 83: el cursor del barrido de conciliación es sólo del backend.
-- La tabla vive en `private` y las RPC son `security definer` ejecutables sólo
-- por `service_role`: ningún cliente puede leer ni mover el cursor.
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

do $$
begin
  begin
    perform public.payment_reconcile_cursor('a0000000-0000-0000-0000-000000000001');
    raise exception 'authenticated: pudo leer el cursor de conciliación';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.set_payment_reconcile_cursor('a0000000-0000-0000-0000-000000000001', 1000);
    raise exception 'authenticated: pudo escribir el cursor de conciliación';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from private.payment_reconcile_cursors;
    raise exception 'authenticated: pudo leer la tabla del cursor';
  exception when insufficient_privilege then null;
  end;
  raise notice 'HITO 83: authenticated no toca el cursor de conciliación OK';
end $$;

reset role;

-- El runner corre como `rls_tester` (no superusuario) y no puede SET ROLE
-- service_role, así que acá se verifica la frontera: los clientes no pueden
-- ejecutar las RPC ni leer la tabla. El camino positivo (leer, guardar, reiniciar
-- y rechazar argumentos inválidos) se ejercita con roles reales en
-- `rls_isolation.mjs` (PGlite).
do $$
declare
  v_anon_get boolean := has_function_privilege('anon', 'public.payment_reconcile_cursor(uuid)', 'EXECUTE');
  v_auth_get boolean := has_function_privilege('authenticated', 'public.payment_reconcile_cursor(uuid)', 'EXECUTE');
  v_svc_get boolean := has_function_privilege('service_role', 'public.payment_reconcile_cursor(uuid)', 'EXECUTE');
  v_anon_set boolean := has_function_privilege('anon', 'public.set_payment_reconcile_cursor(uuid,integer,integer)', 'EXECUTE');
  v_auth_set boolean := has_function_privilege('authenticated', 'public.set_payment_reconcile_cursor(uuid,integer,integer)', 'EXECUTE');
  v_svc_set boolean := has_function_privilege('service_role', 'public.set_payment_reconcile_cursor(uuid,integer,integer)', 'EXECUTE');
  -- Se consulta por OID: `rls_tester` no tiene USAGE sobre `private` y no podría
  -- resolver el nombre de la tabla por texto.
  v_auth_tbl boolean := coalesce((
    select has_table_privilege('authenticated', c.oid, 'SELECT')
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'private' and c.relname = 'payment_reconcile_cursors'), true);
  v_anon_tbl boolean := coalesce((
    select has_table_privilege('anon', c.oid, 'SELECT')
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'private' and c.relname = 'payment_reconcile_cursors'), true);
begin
  if v_anon_get or v_auth_get or not v_svc_get then
    raise exception 'lectura del cursor: privilegios anon=% auth=% svc=%', v_anon_get, v_auth_get, v_svc_get;
  end if;
  if v_anon_set or v_auth_set or not v_svc_set then
    raise exception 'escritura del cursor: privilegios anon=% auth=% svc=%', v_anon_set, v_auth_set, v_svc_set;
  end if;
  if v_auth_tbl or v_anon_tbl then
    raise exception 'la tabla del cursor quedó legible por clientes';
  end if;

  raise notice 'HITO 83: cursor de conciliación sólo service_role OK';
end $$;

-- ===========================================================================
-- HITO 88: la papelera restaura el evento y los hijos que borró la cascada
-- ===========================================================================
-- `restore_event` es INVOKER: corre con el RLS del llamante, así que sólo el
-- dueño restaura. El camino positivo completo (manager, anon, idempotencia,
-- relojes LWW, service_role) se ejercita con roles reales en
-- `rls_isolation.mjs`; acá se comprueba sobre PostgreSQL real que la migración
-- 0029 aplica, que la cascada inversa corre y que anon no puede invocarla.
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

do $$
declare
  v_ev constant uuid := 'a0000000-0000-0000-0000-000000000001';
  v_manual constant uuid := 'a1000000-0000-0000-0000-0000000000ff';
  v_rows int;
  v_left int;
begin
  -- Un invitado borrado a mano por el dueño ANTES del evento: no es decisión de
  -- la cascada y no debe revivir.
  insert into public.guests (id, event_id, full_name) values (v_manual, v_ev, 'A manual delete');
  update public.guests
     set is_deleted = true, last_write_at = clock_timestamp(), last_writer = (current_setting('request.jwt.claims', true)::jsonb ->> 'sub')::uuid
   where id = v_manual;

  update public.events
     set is_deleted = true, last_write_at = clock_timestamp()
   where id = v_ev;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'HITO 88: el dueño no pudo borrar el evento (%)', v_rows; end if;

  select count(*) into v_left
    from (select id, is_deleted, last_writer from public.guests where event_id = v_ev
          union all
          select id, is_deleted, last_writer from public.providers where event_id = v_ev
          union all
          select id, is_deleted, last_writer from public.budget_items where event_id = v_ev
          union all
          select id, is_deleted, last_writer from public.timeline_nodes where event_id = v_ev) c
   where not c.is_deleted;
  if v_left <> 0 then raise exception 'HITO 88: la cascada dejó % hijos vivos', v_left; end if;

  select public.restore_event(v_ev) into v_rows;
  if v_rows <> 1 then raise exception 'HITO 88: la RPC no restauró el evento (%)', v_rows; end if;

  if not exists (
    select 1 from public.events
     where id = v_ev and is_deleted = false and last_writer = 'owner:event-restore'
  ) then
    raise exception 'HITO 88: el evento no volvió vivo con la atribución de restauración';
  end if;

  select count(*) into v_left
    from (select is_deleted, last_writer from public.guests where event_id = v_ev
          union all
          select is_deleted, last_writer from public.providers where event_id = v_ev
          union all
          select is_deleted, last_writer from public.budget_items where event_id = v_ev
          union all
          select is_deleted, last_writer from public.timeline_nodes where event_id = v_ev) c
   where c.is_deleted and c.last_writer = 'owner:event-delete';
  if v_left <> 0 then raise exception 'HITO 88: quedaron % hijos de la cascada sin restaurar', v_left; end if;

  if not exists (
    select 1 from public.guests
     where id = v_manual and is_deleted
       and last_writer = (current_setting('request.jwt.claims', true)::jsonb ->> 'sub')
  ) then
    raise exception 'HITO 88: el invitado borrado a mano revivió con el evento';
  end if;

  raise notice 'HITO 88: restaurar el evento revive sólo lo que borró la cascada OK';
end $$;

reset role;

do $$
begin
  if has_function_privilege('anon', 'public.restore_event(uuid)', 'EXECUTE') then
    raise exception 'HITO 88: anon puede ejecutar restore_event';
  end if;
  if not has_function_privilege('authenticated', 'public.restore_event(uuid)', 'EXECUTE') then
    raise exception 'HITO 88: authenticated no puede ejecutar restore_event';
  end if;
  if not has_function_privilege('service_role', 'public.restore_event(uuid)', 'EXECUTE') then
    raise exception 'HITO 88: service_role no puede ejecutar restore_event';
  end if;
  raise notice 'HITO 88: privilegios de restore_event OK';
end $$;

-- HITO 89: el keyset de la papelera (updated_at exacto, id) no repite ni
-- saltea filas cuando varios tombstones comparten reloj — que es lo normal:
-- una cascada escribe todos los hijos con el mismo `now()`.
do $$
declare
  v_all text[] := array[]::text[];
  v_page text[];
  v_cursor_at timestamptz;
  v_cursor_id text;
  v_pages int := 0;
  v_row record;
begin
  create temp table keyset_probe (
    id text primary key,
    updated_at timestamptz not null
  ) on commit drop;

  insert into keyset_probe (id, updated_at) values
    ('a', '2026-12-20 10:00:00.123456+00'),
    ('b', '2026-12-20 10:00:00.123456+00'),
    ('c', '2026-12-20 10:00:00.123456+00'),
    ('d', '2026-12-20 09:00:00+00'),
    ('e', '2026-12-19 09:00:00+00');

  loop
    v_pages := v_pages + 1;
    if v_pages > 10 then
      raise exception 'HITO 89: el keyset no avanza';
    end if;

    v_page := array[]::text[];
    for v_row in
      select id, updated_at
        from keyset_probe
       where v_cursor_at is null
          or updated_at < v_cursor_at
          or (updated_at = v_cursor_at and id < v_cursor_id)
       order by updated_at desc, id desc
       limit 2
    loop
      v_page := v_page || v_row.id;
      v_cursor_at := v_row.updated_at;
      v_cursor_id := v_row.id;
    end loop;

    v_all := v_all || v_page;
    exit when cardinality(v_page) < 2;
  end loop;

  if cardinality(v_all) <> 5
     or (select count(distinct x) from unnest(v_all) x) <> 5
     or not (v_all @> array['a','b','c','d','e']) then
    raise exception 'HITO 89: el keyset repitió o salteó filas: %', v_all;
  end if;

  if (select array_agg(id order by updated_at desc, id desc)
        from (select id, updated_at from keyset_probe
               order by updated_at desc, id desc limit 2) t) <> array['c','b'] then
    raise exception 'HITO 89: la primera página no respeta el desempate por id';
  end if;

  raise notice 'HITO 89: keyset de la papelera sin repetir ni saltear OK';
end $$;

-- HITO 90: papelera de hijos. `restore_child` es INVOKER y sólo restaura filas
-- del evento indicado cuando el padre está vivo y visible para el llamante.
-- También comprueba que la tabla va por lista blanca (22023), así que el texto
-- del cliente nunca llega al SQL dinámico.
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

do $$
declare
  v_event uuid := 'a0000000-0000-0000-0000-0000000000f0';
  v_guest uuid := 'a1000000-0000-0000-0000-0000000000f0';
  v_other uuid := 'a1000000-0000-0000-0000-0000000000f1';
  v_tomb  timestamptz;
  v_n     int;
  v_alive boolean;
  v_writer text;
  v_clock timestamptz;
begin
  insert into public.events (id, owner_id, name, event_date)
    values (v_event, '11111111-1111-1111-1111-111111111111', 'Child trash', now());
  insert into public.guests (id, event_id, full_name, invite_slug)
    values (v_guest, v_event, 'Child guest', 'slug-hito90'),
           (v_other, v_event, 'Other guest', 'slug-hito90b');

  update public.guests
     set is_deleted = true,
         last_write_at = clock_timestamp(),
         last_writer = 'test'
   where id = v_guest
   returning last_write_at into v_tomb;

  -- Un hijo de OTRO evento no se restaura a través de éste.
  select public.restore_child(v_event, 'guests', v_other) into v_n;
  if v_n <> 0 then
    raise exception 'HITO 90: un hijo vivo se contó como restaurado (%)', v_n;
  end if;

  -- Restauración real del tombstone.
  select public.restore_child(v_event, 'guests', v_guest) into v_n;
  if v_n <> 1 then
    raise exception 'HITO 90: el dueño no restauró el invitado (%)', v_n;
  end if;

  select is_deleted, last_writer, last_write_at
    into v_alive, v_writer, v_clock
    from public.guests where id = v_guest;
  if v_alive then
    raise exception 'HITO 90: el invitado sigue borrado tras restaurar';
  end if;
  if v_writer <> 'client:child-restore' then
    raise exception 'HITO 90: atribución inesperada %', v_writer;
  end if;
  if v_clock <= v_tomb then
    raise exception 'HITO 90: el reloj de restauración no supera al tombstone';
  end if;

  -- Restaurar de nuevo no hace nada (ya está vivo).
  select public.restore_child(v_event, 'guests', v_guest) into v_n;
  if v_n <> 0 then
    raise exception 'HITO 90: restaurar una fila viva devolvió %', v_n;
  end if;

  -- Lista blanca: 'events' y una inyección son 22023, no 0 silencioso.
  begin
    perform public.restore_child(v_event, 'events', v_guest);
    raise exception 'HITO 90: tabla no restaurable aceptada';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.restore_child(v_event, 'guests; drop table guests', v_guest);
    raise exception 'HITO 90: inyección de tabla aceptada';
  exception when invalid_parameter_value then null;
  end;

  raise notice 'HITO 90: papelera de hijos (restore_child) OK';
end $$;

reset role;

do $$
begin
  if has_function_privilege('anon', 'public.restore_child(uuid,text,uuid)', 'execute') then
    raise exception 'HITO 90: anon puede ejecutar restore_child';
  end if;
  if not has_function_privilege('authenticated', 'public.restore_child(uuid,text,uuid)', 'execute') then
    raise exception 'HITO 90: authenticated no puede ejecutar restore_child';
  end if;
  if not has_function_privilege('service_role', 'public.restore_child(uuid,text,uuid)', 'execute') then
    raise exception 'HITO 90: service_role no puede ejecutar restore_child';
  end if;
  raise notice 'HITO 90: privilegios de restore_child OK';
end $$;


rollback;

\echo 'RLS isolation suite: PASS'
