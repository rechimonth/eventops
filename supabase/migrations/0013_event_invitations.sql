-- 0013_event_invitations.sql
-- HITO 33: invitar a personas que todavía no tienen cuenta.
--
-- El HITO 31 invita por email, pero solo funciona si la persona YA está
-- registrada (`event_members.user_id` es un UUID de `auth.users`). Para el caso
-- normal —el organizador conoce el email, no el UUID, y la persona todavía no
-- se registró— hace falta una invitación pendiente que se resuelva recién
-- cuando la persona acepta con su sesión.
--
-- Modelo:
--   * `event_invitations` guarda una invitación pendiente por (evento, email).
--     El `token` es una capability de 128 bits (mismo criterio que
--     `guests.invite_slug` en 0009): quien lo tiene puede aceptar, nadie puede
--     enumerarlo.
--   * El propietario crea, lista y revoca invitaciones de SU evento (RLS).
--   * El invitado NO puede leer la tabla (no debe poder enumerar tokens). Acepta
--     por `accept_event_invitation(token)`, una función SECURITY DEFINER que:
--       - exige sesión (`auth.uid()`);
--       - compara el email de la invitación con el claim `email` del JWT (nunca
--         con un email enviado por el cliente, que sería falsificable);
--       - rechaza tokens vencidos o ya usados por otra persona;
--       - inserta la membresía en `event_members` con el rol de la invitación.
--   * `anon` no tiene acceso a la tabla ni a la función: la invitación siempre
--     requiere una cuenta autenticada.
--
-- Aditiva e idempotente. No modifica migraciones históricas ni schema.sql.

-- 1) Tabla de invitaciones pendientes ---------------------------------------
create table if not exists public.event_invitations (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  email text not null,
  role text not null default 'staff',
  token text not null default replace(gen_random_uuid()::text, '-', ''),
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  accepted_at timestamptz,
  accepted_by uuid,
  constraint event_invitations_role_check check (role in ('manager', 'staff')),
  -- El email se guarda normalizado; el RPC compara contra el JWT en minúsculas.
  constraint event_invitations_email_check check (
    email = lower(email)
    and char_length(email) between 3 and 254
    and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
  ),
  -- Mismo formato que `guests.invite_slug`: 128 bits en hex, URL-safe.
  constraint event_invitations_token_check check (token ~ '^[a-f0-9]{32}$'),
  -- Una invitación está pendiente (ambos nulos) o aceptada (ambos seteados).
  constraint event_invitations_accepted_check check (
    (accepted_at is null) = (accepted_by is null)
  )
);

create unique index if not exists event_invitations_token_key
  on public.event_invitations (token);

create index if not exists idx_event_invitations_event
  on public.event_invitations (event_id, created_at);

alter table public.event_invitations enable row level security;

-- 2) RLS: solo el propietario ve y gestiona las invitaciones de su evento -----
--    El invitado no lee la tabla (evita enumerar tokens): acepta por el RPC.
drop policy if exists event_invitations_select on public.event_invitations;
create policy event_invitations_select on public.event_invitations
  for select to authenticated
  using (public.is_event_owner(event_id));

drop policy if exists event_invitations_insert on public.event_invitations;
create policy event_invitations_insert on public.event_invitations
  for insert to authenticated
  with check (public.is_event_owner(event_id) and created_by = auth.uid());

drop policy if exists event_invitations_update on public.event_invitations;
create policy event_invitations_update on public.event_invitations
  for update to authenticated
  using (public.is_event_owner(event_id))
  with check (public.is_event_owner(event_id));

drop policy if exists event_invitations_delete on public.event_invitations;
create policy event_invitations_delete on public.event_invitations
  for delete to authenticated
  using (public.is_event_owner(event_id));

-- 3) Aceptación por token ----------------------------------------------------
--    Devuelve un jsonb con `status` (y `event_id`/`role` cuando acepta) en vez
--    de lanzar excepción: el cliente distingue "token vencido" de "email
--    equivocado" sin filtrar si el token existía para otro usuario.
create or replace function public.accept_event_invitation(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_token text := lower(btrim(coalesce(p_token, '')));
  inv public.event_invitations%rowtype;
  v_owner uuid;
  v_role text;
begin
  if v_uid is null then
    return jsonb_build_object('status', 'unauthenticated');
  end if;

  if v_token = '' then
    return jsonb_build_object('status', 'not_found');
  end if;

  select * into inv
    from public.event_invitations
   where token = v_token
   for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- Reintento del mismo usuario: idempotente, devuelve el rol real.
  if inv.accepted_at is not null then
    if inv.accepted_by = v_uid then
      select m.role into v_role
        from public.event_members m
       where m.event_id = inv.event_id and m.user_id = v_uid;
      return jsonb_build_object(
        'status', 'accepted',
        'event_id', inv.event_id,
        'role', coalesce(v_role, inv.role)
      );
    end if;
    return jsonb_build_object('status', 'already_used');
  end if;

  if inv.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  -- El email sale del JWT, nunca de un parámetro del cliente.
  if v_email = '' or v_email <> inv.email then
    return jsonb_build_object('status', 'email_mismatch');
  end if;

  select e.owner_id into v_owner
    from public.events e
   where e.id = inv.event_id;

  -- El propietario ya tiene acceso total; no hace falta una membresía.
  if v_owner = v_uid then
    return jsonb_build_object('status', 'already_owner');
  end if;

  insert into public.event_members (event_id, user_id, role)
  values (inv.event_id, v_uid, inv.role)
  on conflict (event_id, user_id) do nothing;

  select m.role into v_role
    from public.event_members m
   where m.event_id = inv.event_id and m.user_id = v_uid;

  update public.event_invitations
     set accepted_at = now(), accepted_by = v_uid
   where id = inv.id;

  return jsonb_build_object(
    'status', 'accepted',
    'event_id', inv.event_id,
    'role', v_role
  );
end;
$$;

-- 4) Privilegios: anon sin acceso; authenticated bajo RLS; service_role total.
do $mig$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.event_invitations from anon;
    revoke all on function public.accept_event_invitation(text) from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant select, insert, update, delete on public.event_invitations to authenticated;
    grant execute on function public.accept_event_invitation(text) to authenticated;
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on public.event_invitations to service_role;
    grant execute on function public.accept_event_invitation(text) to service_role;
  end if;
end
$mig$;

-- La función no se expone a PUBLIC/anon.
revoke all on function public.accept_event_invitation(text) from public;
