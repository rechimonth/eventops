-- 0010_event_members.sql
-- HITO 20: colaboradores por evento — base del modelo de organizaciones.
--
-- Hasta 0009 el único acceso posible era el del propietario (`events.owner_id`).
-- Esta migración define un modelo de membresías mínimo y explícito:
--
--   * owner   -> implícito en `events.owner_id`. Control total del evento.
--   * manager -> colaborador con escritura sobre los datos operativos
--                (guests/providers/budget_items/timeline_nodes), lectura del
--                evento y de su auditoría. NO edita el evento raíz, NO borra el
--                evento y NO gestiona la membresía.
--   * staff   -> colaborador de solo lectura (consulta el evento y sus hijos).
--
-- Decisiones de seguridad:
--   * `event_members` es plano de control (no se sincroniza con WatermelonDB).
--   * Las comprobaciones de rol viven en funciones SECURITY DEFINER para evitar
--     la recursión de políticas: la política de `events` consulta
--     `event_role()`, que a su vez consulta `event_members`. Al ejecutarse como
--     el dueño de las tablas, RLS no se aplica dentro de la función.
--   * Se mantienen las políticas de 0003 (propietario) y se añaden políticas
--     permisivas por rol: en PostgreSQL las políticas permisivas se combinan
--     con OR, así que el propietario conserva exactamente el acceso anterior.
--   * Nadie puede insertarse/ascenderse a sí mismo: INSERT/UPDATE exigen
--     `is_event_owner(event_id)` y `user_id <> auth.uid()`.
--   * `anon` sigue sin acceso: el RSVP público continúa por el backend.
--
-- Aditiva e idempotente. No modifica migraciones históricas ni schema.sql.

-- 1) Tabla de membresías por evento -----------------------------------------
create table if not exists public.event_members (
  event_id uuid not null references public.events(id) on delete cascade,
  user_id uuid not null,
  role text not null default 'staff',
  created_at timestamptz not null default now(),
  constraint event_members_pkey primary key (event_id, user_id),
  constraint event_members_role_check check (role in ('manager', 'staff'))
);

-- "eventos en los que colaboro" por usuario.
create index if not exists idx_event_members_user on public.event_members(user_id);

alter table public.event_members enable row level security;

-- 2) Helpers SECURITY DEFINER (sin recursión de RLS) ------------------------
create or replace function public.is_event_owner(ev uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.events e
    where e.id = ev and e.owner_id = auth.uid()
  );
$$;

-- Devuelve 'owner' | 'manager' | 'staff' | null para el usuario autenticado.
create or replace function public.event_role(ev uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case
    when exists (
      select 1 from public.events e
      where e.id = ev and e.owner_id = auth.uid()
    ) then 'owner'
    else (
      select m.role
      from public.event_members m
      where m.event_id = ev and m.user_id = auth.uid()
    )
  end;
$$;

-- 3) Políticas de `event_members` -------------------------------------------
-- Cualquier miembro (y el propietario) ve la plantilla del evento; solo el
-- propietario la gestiona. Un miembro puede salir por sí mismo.
drop policy if exists event_members_select on public.event_members;
create policy event_members_select on public.event_members
  for select to authenticated
  using (public.event_role(event_id) is not null);

drop policy if exists event_members_insert on public.event_members;
create policy event_members_insert on public.event_members
  for insert to authenticated
  with check (public.is_event_owner(event_id) and user_id <> auth.uid());

drop policy if exists event_members_update on public.event_members;
create policy event_members_update on public.event_members
  for update to authenticated
  using (public.is_event_owner(event_id))
  with check (public.is_event_owner(event_id) and user_id <> auth.uid());

drop policy if exists event_members_delete on public.event_members;
create policy event_members_delete on public.event_members
  for delete to authenticated
  using (public.is_event_owner(event_id));

drop policy if exists event_members_leave on public.event_members;
create policy event_members_leave on public.event_members
  for delete to authenticated
  using (user_id = auth.uid());

-- 4) `events`: el propietario y los miembros leen; editar/borrar sigue siendo
--    exclusivo del propietario (evita transferir la propiedad del evento).
drop policy if exists events_member_select on public.events;
create policy events_member_select on public.events
  for select to authenticated
  using (public.event_role(id) is not null);

-- 5) Tablas hijas: lectura para cualquier rol, escritura para owner/manager ---
--    `timeline_nodes` se trata aparte porque además debe respetar la tenencia
--    de `provider_id` que impone 0005: una política permisiva nueva se combina
--    con OR y saltaría ese guard, así que la repetimos aquí de forma explícita.
do $mig$
declare
  t text;
begin
  foreach t in array array['guests', 'providers', 'budget_items'] loop
    execute format('drop policy if exists %I on public.%I', t || '_member_select', t);
    execute format(
      'create policy %I on public.%I for select to authenticated '
      'using (public.event_role(event_id) is not null)',
      t || '_member_select', t
    );

    execute format('drop policy if exists %I on public.%I', t || '_member_insert', t);
    execute format(
      'create policy %I on public.%I for insert to authenticated '
      'with check (public.event_role(event_id) in (''owner'', ''manager''))',
      t || '_member_insert', t
    );

    execute format('drop policy if exists %I on public.%I', t || '_member_update', t);
    execute format(
      'create policy %I on public.%I for update to authenticated '
      'using (public.event_role(event_id) in (''owner'', ''manager'')) '
      'with check (public.event_role(event_id) in (''owner'', ''manager''))',
      t || '_member_update', t
    );

    execute format('drop policy if exists %I on public.%I', t || '_member_delete', t);
    execute format(
      'create policy %I on public.%I for delete to authenticated '
      'using (public.event_role(event_id) in (''owner'', ''manager''))',
      t || '_member_delete', t
    );
  end loop;
end
$mig$;

drop policy if exists timeline_nodes_member_select on public.timeline_nodes;
create policy timeline_nodes_member_select on public.timeline_nodes
  for select to authenticated
  using (public.event_role(event_id) is not null);

drop policy if exists timeline_nodes_member_insert on public.timeline_nodes;
create policy timeline_nodes_member_insert on public.timeline_nodes
  for insert to authenticated
  with check (
    public.event_role(event_id) in ('owner', 'manager')
    and (
      provider_id is null
      or public.event_role(
        (select p.event_id from public.providers p where p.id = provider_id)
      ) in ('owner', 'manager')
    )
  );

drop policy if exists timeline_nodes_member_update on public.timeline_nodes;
create policy timeline_nodes_member_update on public.timeline_nodes
  for update to authenticated
  using (public.event_role(event_id) in ('owner', 'manager'))
  with check (
    public.event_role(event_id) in ('owner', 'manager')
    and (
      provider_id is null
      or public.event_role(
        (select p.event_id from public.providers p where p.id = provider_id)
      ) in ('owner', 'manager')
    )
  );

drop policy if exists timeline_nodes_member_delete on public.timeline_nodes;
create policy timeline_nodes_member_delete on public.timeline_nodes
  for delete to authenticated
  using (public.event_role(event_id) in ('owner', 'manager'));

-- 6) Auditoría: los colaboradores leen la auditoría de su evento. Las
--    escrituras siguen viniendo solo de los triggers (sin política de INSERT).
drop policy if exists audit_logs_member_select on public.audit_logs;
create policy audit_logs_member_select on public.audit_logs
  for select to authenticated
  using (public.event_role(event_id) is not null);

-- 7) Privilegios: anon sin acceso; authenticated bajo RLS; service_role total.
do $mig$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.event_members from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant select, insert, update, delete on public.event_members to authenticated;
    grant execute on function public.is_event_owner(uuid) to authenticated;
    grant execute on function public.event_role(uuid) to authenticated;
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on public.event_members to service_role;
    grant execute on function public.is_event_owner(uuid) to service_role;
    grant execute on function public.event_role(uuid) to service_role;
  end if;
end
$mig$;

-- Las funciones son internas: no se exponen a PUBLIC/anon.
revoke all on function public.is_event_owner(uuid) from public;
revoke all on function public.event_role(uuid) from public;
