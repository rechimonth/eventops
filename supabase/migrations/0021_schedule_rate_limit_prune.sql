-- 0021_schedule_rate_limit_prune.sql
-- HITO 62: programar la poda de private.api_rate_limits y fijar la retención.
--
-- `prune_api_rate_limits` (0019) existía pero nada la invocaba: la tabla privada
-- del limitador crecía sin techo y el borrado nunca ocurría en producción.
--
-- Retención operativa: 48 h (172800 s). La ventana del limitador es de 60 s, así
-- que 48 h de buckets inactivos sobran para investigar abuso y mantienen la
-- tabla en pocas filas. Rango admitido por la función: 1 h .. 30 días.
-- Frecuencia: cada 15 min. Borrar es barato y no compite con el camino crítico.
--
-- pg_cron no está disponible en todos los entornos (PGlite/WASM de los tests,
-- imágenes `postgres` sin extensiones). La migración NO debe romper ahí: se
-- detecta la API de pg_cron y, si falta, se devuelve 'pg_cron_unavailable' para
-- que el operador lo programe a mano (ver README, "Retención del limitador").

create or replace function public.ensure_rate_limit_prune_job(
  p_retention_seconds integer default 172800,
  p_schedule text default '*/15 * * * *'
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  v_job_name constant text := 'eventops-prune-api-rate-limits';
  v_command text;
  v_fields text[];
  v_existing integer;
begin
  if p_retention_seconds is null or p_retention_seconds < 3600
     or p_retention_seconds > 2592000 then
    raise exception 'invalid retention window' using errcode = '22023';
  end if;

  if p_schedule is null then
    raise exception 'invalid cron schedule' using errcode = '22023';
  end if;
  v_fields := regexp_split_to_array(btrim(p_schedule), '\s+');
  if array_length(v_fields, 1) is null
     or array_length(v_fields, 1) not in (5, 6)
     or exists (select 1 from unnest(v_fields) as f where f !~ '^[0-9*/,-]+$') then
    raise exception 'invalid cron schedule' using errcode = '22023';
  end if;

  -- Sin pg_cron no hay nada que programar; el llamador decide qué hacer.
  if to_regclass('cron.job') is null
     or to_regprocedure('cron.schedule(text,text,text)') is null then
    return 'pg_cron_unavailable';
  end if;

  v_command := format('select public.prune_api_rate_limits(%s)', p_retention_seconds);

  -- Idempotente: reemplaza el job si ya existe (cron.unschedule falla si no
  -- existe, así que se consulta antes).
  execute format('select count(*) from cron.job where jobname = %L', v_job_name)
    into v_existing;
  if v_existing > 0 then
    execute format('select cron.unschedule(%L)', v_job_name);
  end if;
  execute format('select cron.schedule(%L, %L, %L)', v_job_name, p_schedule, v_command);

  return 'scheduled';
end;
$function$;

-- Solo el rol que migra (operador) programa jobs: no es una capacidad de la
-- app. Se revoca de todos los roles de cliente y del backend.
revoke all on function public.ensure_rate_limit_prune_job(integer, text)
  from public, anon, authenticated, service_role;

-- Registro al aplicar la migración. Nunca falla por el entorno: si pg_cron no
-- está o el rol no puede usarlo, se avisa y se sigue.
do $$
declare
  v_status text;
begin
  begin
    v_status := public.ensure_rate_limit_prune_job();
  exception when insufficient_privilege then
    v_status := 'permission_denied';
  end;
  raise notice 'HITO 62: rate-limit prune job: %', v_status;
end $$;
