-- 0025_payments_ledger.sql
-- HITO 72: el webhook de Mercado Pago procesa el pago.
--
-- Hasta el HITO 71 `/webhooks/mercadopago` verificaba la firma, deduplicaba la
-- entrega y respondía 200: el pago nunca se leía. Ahora el backend consulta
-- `GET /v1/payments/{id}` y guarda el resultado en este libro.
--
-- Por qué el libro es privado: la app móvil todavía no muestra pagos. Abrir una
-- tabla de dinero a la Data API sin UI que la consuma sólo agrega superficie; el
-- único escritor es el webhook (service_role). Cuando la app necesite leerlos,
-- será una migración con RLS por `event_id` como el resto.
--
-- Regla de aplicación (LWW con protección de estados finales): una entrega sólo
-- pisa la fila si `mp_last_updated` es estrictamente más nueva, o si llega con
-- el mismo timestamp y la fila guardada aún NO es final mientras la nueva sí.
-- Sin la segunda rama se perdía `pending -> approved` cuando Mercado Pago
-- fechaba dos cambios en el mismo segundo; sin la primera, una reentrega vieja
-- degradaba un pago aprobado. La regla vive en SQL, no en el proceso, porque
-- dos réplicas pueden procesar la misma notificación a la vez.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;

create table if not exists private.payments (
  mp_payment_id text primary key
    check (mp_payment_id ~ '^[0-9]{1,64}$'),
  -- Puede ser null: por ahora no hay checkout propio que fije
  -- `external_reference`; sólo se enlaza si apunta a un evento que exista.
  event_id uuid references public.events(id) on delete set null,
  external_reference text
    check (external_reference is null or char_length(external_reference) between 1 and 200),
  status text not null check (status in (
    'approved', 'authorized', 'pending', 'in_process', 'in_mediation',
    'rejected', 'cancelled', 'refunded', 'charged_back', 'unknown'
  )),
  status_detail text
    check (status_detail is null or char_length(status_detail) between 1 and 200),
  amount numeric(12,2) not null check (amount >= 0),
  currency text check (currency is null or currency ~ '^[A-Z]{3}$'),
  live_mode boolean,
  mp_last_updated timestamptz not null,
  received_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);

create index if not exists payments_event_idx on private.payments (event_id);

alter table private.payments enable row level security;
revoke all on private.payments from public, anon, authenticated, service_role;

-- Guarda (o actualiza) un pago. Devuelve `true` si la fila quedó aplicada y
-- `false` si la notificación era más vieja que lo guardado (se ignora).
create or replace function public.record_payment(
  p_mp_payment_id text,
  p_status text,
  p_amount numeric,
  p_status_detail text default null,
  p_currency text default null,
  p_external_reference text default null,
  p_live_mode boolean default null,
  p_mp_last_updated timestamptz default null
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, private, public
as $function$
declare
  v_applied boolean;
  v_event_id uuid;
  v_last_updated timestamptz;
begin
  -- Lo que no encaja en el vocabulario cerrado se rechaza en vez de guardarse
  -- a medias (un estado inventado nunca debe parecer "aprobado").
  if p_mp_payment_id is null or p_mp_payment_id !~ '^[0-9]{1,64}$' then
    raise exception 'invalid payment id' using errcode = '22023';
  end if;
  if p_status is null or p_status not in (
    'approved', 'authorized', 'pending', 'in_process', 'in_mediation',
    'rejected', 'cancelled', 'refunded', 'charged_back', 'unknown'
  ) then
    raise exception 'invalid payment status' using errcode = '22023';
  end if;
  if p_amount is null or p_amount < 0 or p_amount > 9999999999.99 then
    raise exception 'invalid payment amount' using errcode = '22023';
  end if;
  if p_currency is not null and p_currency !~ '^[A-Z]{3}$' then
    raise exception 'invalid payment currency' using errcode = '22023';
  end if;

  v_last_updated := coalesce(p_mp_last_updated, clock_timestamp());

  -- La relación con el evento se resuelve, nunca se inventa: si el
  -- `external_reference` no es un uuid de un evento existente, queda null y la
  -- FK se mantiene satisfecha.
  if p_external_reference ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select e.id into v_event_id
      from public.events e
     where e.id = p_external_reference::uuid;
  end if;

  insert into private.payments (
    mp_payment_id, event_id, external_reference, status, status_detail,
    amount, currency, live_mode, mp_last_updated
  ) values (
    p_mp_payment_id, v_event_id, p_external_reference, p_status, p_status_detail,
    p_amount, p_currency, p_live_mode, v_last_updated
  )
  on conflict (mp_payment_id) do update
     set event_id = coalesce(excluded.event_id, private.payments.event_id),
         external_reference = coalesce(
           excluded.external_reference, private.payments.external_reference),
         status = excluded.status,
         status_detail = excluded.status_detail,
         amount = excluded.amount,
         currency = coalesce(excluded.currency, private.payments.currency),
         live_mode = coalesce(excluded.live_mode, private.payments.live_mode),
         mp_last_updated = excluded.mp_last_updated,
         updated_at = clock_timestamp()
   where excluded.mp_last_updated > private.payments.mp_last_updated
      or (excluded.mp_last_updated = private.payments.mp_last_updated
          and private.payments.status not in ('approved', 'refunded', 'charged_back')
          and excluded.status in ('approved', 'refunded', 'charged_back'))
  returning true into v_applied;

  -- `where` del `do update` que no se cumple no devuelve fila: se ignoró.
  if v_applied is null then
    return false;
  end if;
  return true;
end;
$function$;

revoke all on function public.record_payment(text, text, numeric, text, text, text, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_payment(text, text, numeric, text, text, text, boolean, timestamptz)
  to service_role;

-- Libera la marca de entrega del webhook (0024) cuando el procesamiento falló.
-- Sin esto, la marca quedaba tomada por una entrega que terminó en 503 y el
-- reintento de Mercado Pago con el mismo `x-request-id` se acusaba como
-- "duplicado": el pago no se procesaba nunca.
create or replace function public.release_webhook_delivery(p_request_id text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, private
as $function$
begin
  if p_request_id is null or char_length(p_request_id) not between 1 and 200 then
    raise exception 'invalid request id' using errcode = '22023';
  end if;

  delete from private.webhook_events where request_id = p_request_id;
end;
$function$;

revoke all on function public.release_webhook_delivery(text) from public, anon, authenticated;
grant execute on function public.release_webhook_delivery(text) to service_role;
