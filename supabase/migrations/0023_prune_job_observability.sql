-- 0023_prune_job_observability.sql
-- HITO 68: hacer observable el job de poda del limitador.
--
-- `ensure_rate_limit_prune_job` (0021) programa `eventops-prune-api-rate-limits`
-- pero nadie podía responder "¿está el job programado? ¿está fallando?". Esta
-- función expone el estado para una sonda de salud sin dar acceso a la app al
-- esquema `cron` ni filtrar comandos/mensajes crudos.
--
-- Devuelve un jsonb compacto con:
--   available, scheduled, active, schedule, last_run_at, last_status,
--   last_error (truncado), consecutive_failures, healthy, reason.
--
-- Degradación honesta: sin pg_cron devuelve available=false / reason
-- 'pg_cron_unavailable' en vez de romper la sonda.

create or replace function public.prune_job_health()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $function$
declare
  v_job_name constant text := 'eventops-prune-api-rate-limits';
  v_available boolean;
  v_scheduled boolean := false;
  v_schedule text;
  v_active boolean;
  v_last_run_at timestamptz;
  v_last_status text;
  v_last_error text;
  v_statuses text[];
  v_status text;
  v_failures integer := 0;
  v_job_count integer;
  v_healthy boolean;
  v_reason text;
begin
  v_available := to_regclass('cron.job') is not null
             and to_regclass('cron.job_run_details') is not null;

  if not v_available then
    return jsonb_build_object(
      'available', false, 'scheduled', false, 'active', null, 'schedule', null,
      'last_run_at', null, 'last_status', null, 'last_error', null,
      'consecutive_failures', 0, 'healthy', false, 'reason', 'pg_cron_unavailable');
  end if;

  execute format('select count(*) from cron.job where jobname = %L', v_job_name)
    into v_job_count;
  v_scheduled := v_job_count > 0;

  if v_scheduled then
    execute format('select schedule, active from cron.job where jobname = %L limit 1', v_job_name)
      into v_schedule, v_active;
  end if;

  if not v_scheduled then
    return jsonb_build_object(
      'available', true, 'scheduled', false, 'active', null, 'schedule', null,
      'last_run_at', null, 'last_status', null, 'last_error', null,
      'consecutive_failures', 0, 'healthy', false, 'reason', 'job_missing');
  end if;

  execute format($q$
    select d.status, d.return_message, d.start_time
    from cron.job_run_details d
    join cron.job j on j.jobid = d.jobid
    where j.jobname = %L
    order by d.start_time desc
    limit 1
  $q$, v_job_name)
    into v_last_status, v_last_error, v_last_run_at;

  -- Fallos consecutivos: recorre los últimos 20 runs, del más nuevo al más
  -- viejo, y corta en el primer estado que no sea 'failed'.
  execute format($q$
    select array_agg(status order by start_time desc)
    from (
      select d.status, d.start_time
      from cron.job_run_details d
      join cron.job j on j.jobid = d.jobid
      where j.jobname = %L
      order by d.start_time desc
      limit 20
    ) t
  $q$, v_job_name)
    into v_statuses;

  if v_statuses is not null then
    foreach v_status in array v_statuses loop
      exit when v_status is distinct from 'failed';
      v_failures := v_failures + 1;
    end loop;
  end if;

  -- Nunca devolver el mensaje completo (puede traer SQL): se trunca.
  v_last_error := left(v_last_error, 200);

  v_healthy := coalesce(v_active, true) and v_failures = 0;
  v_reason := case
    when not coalesce(v_active, true) then 'job_inactive'
    when v_failures > 0 then 'recent_failures'
    else 'ok'
  end;

  return jsonb_build_object(
    'available', true, 'scheduled', true, 'active', v_active, 'schedule', v_schedule,
    'last_run_at', v_last_run_at, 'last_status', v_last_status, 'last_error', v_last_error,
    'consecutive_failures', v_failures, 'healthy', v_healthy, 'reason', v_reason);
end;
$function$;

-- Solo el backend (service_role) consulta el estado operativo. La app no
-- necesita acceso al esquema cron ni a esta sonda.
revoke all on function public.prune_job_health() from public, anon, authenticated;
grant execute on function public.prune_job_health() to service_role;
