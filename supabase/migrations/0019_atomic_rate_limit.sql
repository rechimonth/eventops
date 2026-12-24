-- 0019_atomic_rate_limit.sql
-- HITO 60: rate limiting atómico y compartido para el backend.
--
-- El límite anterior vivía en memoria por proceso (`Map` en functions/app.ts):
-- con varias réplicas cada una contaba por su cuenta y el atacante multiplicaba
-- el cupo por el número de instancias. Aquí el contador vive en PostgreSQL y se
-- incrementa en una sola sentencia atómica (`insert ... on conflict do update`),
-- así todas las réplicas comparten ventana.
--
-- La tabla es privada: el esquema `private` no está expuesto por la Data API y
-- solo la función `security definer` (owned by the migration role) la toca. El
-- backend la consume con service_role; anon/authenticated no pueden ejecutarla.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;

create table if not exists private.api_rate_limits (
  key_hash text primary key
    check (key_hash ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz not null,
  request_count integer not null check (request_count >= 0),
  updated_at timestamptz not null default clock_timestamp()
);

alter table private.api_rate_limits enable row level security;
revoke all on private.api_rate_limits from public, anon, authenticated, service_role;

-- Consume un cupo de la ventana actual para `p_key_hash`.
-- Devuelve `allowed=false` (y `remaining=0`) cuando se superó `p_limit`; el
-- llamador responde 429. El contador se satura en `p_limit + 1` para no crecer
-- sin límite bajo abuso.
create or replace function public.consume_api_rate_limit(
  p_key_hash text,
  p_limit integer,
  p_window_seconds integer
)
returns table (
  allowed boolean,
  remaining integer,
  reset_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, private
as $function$
declare
  v_now timestamptz := clock_timestamp();
  v_window_started_at timestamptz;
  v_request_count integer;
begin
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$'
     or p_limit is null or p_limit < 1 or p_limit > 10000
     or p_window_seconds is null or p_window_seconds < 1 or p_window_seconds > 86400 then
    raise exception 'invalid rate limit arguments' using errcode = '22023';
  end if;

  insert into private.api_rate_limits (
    key_hash, window_started_at, request_count, updated_at
  )
  values (p_key_hash, v_now, 1, v_now)
  on conflict (key_hash) do update
    set window_started_at = case
          when private.api_rate_limits.window_started_at
                 + make_interval(secs => p_window_seconds) <= v_now
            then v_now
          else private.api_rate_limits.window_started_at
        end,
        request_count = case
          when private.api_rate_limits.window_started_at
                 + make_interval(secs => p_window_seconds) <= v_now
            then 1
          else least(private.api_rate_limits.request_count + 1, p_limit + 1)
        end,
        updated_at = v_now
  returning private.api_rate_limits.window_started_at,
            private.api_rate_limits.request_count
       into v_window_started_at, v_request_count;

  return query
    select
      v_request_count <= p_limit,
      greatest(p_limit - v_request_count, 0),
      v_window_started_at + make_interval(secs => p_window_seconds);
end;
$function$;

revoke all on function public.consume_api_rate_limit(text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.consume_api_rate_limit(text, integer, integer)
  to service_role;

-- Sonda de disponibilidad para /health/ready. No revela detalles de la base.
create or replace function public.backend_healthcheck()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog
as $function$
  select true;
$function$;

revoke all on function public.backend_healthcheck() from public, anon, authenticated;
grant execute on function public.backend_healthcheck() to service_role;

-- Poda explícita. Se invoca desde un scheduler (p. ej. Supabase Cron), no en
-- cada request: borrar filas calientes en el camino crítico añadiría contención.
create or replace function public.prune_api_rate_limits(
  p_older_than_seconds integer default 172800
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, private
as $function$
declare
  v_deleted integer;
begin
  if p_older_than_seconds is null or p_older_than_seconds < 3600
     or p_older_than_seconds > 2592000 then
    raise exception 'invalid retention window' using errcode = '22023';
  end if;

  delete from private.api_rate_limits
   where updated_at < clock_timestamp() - make_interval(secs => p_older_than_seconds);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$function$;

revoke all on function public.prune_api_rate_limits(integer) from public, anon, authenticated;
grant execute on function public.prune_api_rate_limits(integer) to service_role;
