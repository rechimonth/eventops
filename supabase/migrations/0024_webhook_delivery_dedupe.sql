-- 0024_webhook_delivery_dedupe.sql
-- HITO 71: dedupe persistente de entregas del webhook de pagos.
--
-- El anti-replay de `/webhooks/mercadopago` vivía en un `Map` por proceso
-- (functions/app.ts): con varias réplicas, o tras un reinicio, una entrega
-- repetida caía en otro proceso y se volvía a procesar. Aquí la marca vive en
-- PostgreSQL y se inserta de forma atómica (`insert ... on conflict do
-- nothing`), así todas las réplicas comparten el estado y sobrevive reinicios.
--
-- La tabla es privada: el esquema `private` no está expuesto por la Data API y
-- solo la función `security definer` (owned by the migration role) la toca. El
-- backend la consume con service_role; anon/authenticated no pueden ejecutarla.
--
-- Retención: la firma del webhook sólo es válida 5 min
-- (WEBHOOK_TOLERANCE_SECONDS), así que una reentrega más vieja ya se rechaza por
-- `ts`. La marca sólo necesita cubrir esa ventana; se poda a las 24 h
-- (holgadísimo) en el mismo camino de alta, de modo que la tabla queda en pocas
-- filas sin depender de pg_cron.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;

create table if not exists private.webhook_events (
  request_id text primary key
    check (char_length(request_id) between 1 and 200),
  received_at timestamptz not null default clock_timestamp()
);

create index if not exists webhook_events_received_at_idx
  on private.webhook_events (received_at);

alter table private.webhook_events enable row level security;
revoke all on private.webhook_events from public, anon, authenticated, service_role;

-- Registra una entrega y dice si es nueva (true) o repetida (false).
-- La inserción es atómica: dos réplicas concurrentes con el mismo request-id
-- sólo dejan una fila, así que la segunda ve `duplicate`.
create or replace function public.record_webhook_delivery(p_request_id text)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, private
as $function$
declare
  v_inserted boolean;
begin
  if p_request_id is null or char_length(p_request_id) not between 1 and 200 then
    raise exception 'invalid request id' using errcode = '22023';
  end if;

  insert into private.webhook_events (request_id)
  values (p_request_id)
  on conflict (request_id) do nothing
  returning true into v_inserted;

  -- `on conflict do nothing` no devuelve fila: el request-id ya estaba visto.
  if v_inserted is null then
    return false;
  end if;

  -- Poda oportunista sólo en el camino de alta (poco frecuente), para no
  -- pagar un DELETE en cada reentrega.
  delete from private.webhook_events
   where received_at < clock_timestamp() - interval '24 hours';
  return true;
end;
$function$;

revoke all on function public.record_webhook_delivery(text) from public, anon, authenticated;
grant execute on function public.record_webhook_delivery(text) to service_role;
