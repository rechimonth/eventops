-- 0016_mercadopago_webhook_events.sql
-- Recepción durable e idempotente de notificaciones verificadas.
-- No concede acceso ni modifica suscripciones: los pagos quedan en
-- verified_unmapped hasta que exista una regla de producto/tenant explícita.

create table if not exists public.mercadopago_webhook_events (
  id uuid primary key default gen_random_uuid(),
  request_id text not null unique,
  resource_type text not null,
  resource_id text not null,
  action text,
  live_mode boolean,
  payment_status text,
  payment_status_detail text,
  external_reference text,
  transaction_amount numeric(14,2),
  currency_id text,
  date_approved timestamptz,
  processing_status text not null
    check (processing_status in ('verified_unmapped', 'verified_unhandled')),
  received_at timestamptz not null default now()
);

alter table public.mercadopago_webhook_events enable row level security;

revoke all on public.mercadopago_webhook_events from public, anon, authenticated;
grant all on public.mercadopago_webhook_events to service_role;
