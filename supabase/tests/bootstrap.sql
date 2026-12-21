-- Bootstrap del entorno de pruebas RLS (NO se aplica a producción).
-- Emula los roles y la función auth.uid() de Supabase para poder ejecutar
-- las políticas con claims autenticados reales en un PostgreSQL limpio.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'rls_tester') then
    create role rls_tester login password 'test';
  end if;
end $$;

-- rls_tester puede SET ROLE a authenticated/anon, pero no hereda privilegios:
-- así las aserciones corren realmente como esos roles, no como superusuario.
grant authenticated to rls_tester with inherit false, set true;
grant anon to rls_tester with inherit false, set true;

create schema if not exists auth;

-- Réplica de la definición de Supabase: lee el claim del JWT de sesión.
create or replace function auth.uid() returns uuid
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

-- HITO 33: réplica de auth.jwt() (claims completos), usada por la aceptación
-- de invitaciones para leer el email verificado del JWT.
create or replace function auth.jwt() returns jsonb
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim', true), ''),
    nullif(current_setting('request.jwt.claims', true), ''),
    '{}'
  )::jsonb
$$;

grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on function auth.jwt() to anon, authenticated, service_role;
