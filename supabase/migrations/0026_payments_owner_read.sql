-- 0026_payments_owner_read.sql
-- HITO 73: el dueño puede leer los pagos de sus eventos.
--
-- 0025 creó el libro en `private` porque la app todavía no mostraba pagos: el
-- único escritor era el webhook (service_role). Ahora la app lo muestra, así que
-- se publica una superficie de SOLO LECTURA con RLS por `event_id`.
--
-- Se mantiene la tabla en `private` (no se mueve ni se copia: una sola fuente de
-- verdad para el dinero) y se expone una vista `public.payments` con
-- `security_invoker = true`, para que la RLS de la tabla base se evalúe como el
-- usuario que consulta y no como el dueño de la vista. Una vista normal
-- (security definer) saltearía RLS y dejaría el filtro a cargo de un WHERE
-- escrito a mano: exactamente lo que este proyecto no quiere.
--
-- Consecuencia técnica: una vista `security_invoker` expande la tabla base como
-- el invocador, así que `authenticated` necesita USAGE sobre el esquema `private`
-- y SELECT sobre la tabla. El USAGE no otorga acceso a ningún otro objeto del
-- esquema (siguen sin privilegios) y PostgREST no expone `private`.

alter table private.payments enable row level security;

-- Solo el dueño del evento ve sus pagos. `event_id is null` (pago sin evento
-- enlazado) no es visible para nadie: no hay a quién pertenece.
drop policy if exists payments_owner_select on private.payments;
create policy payments_owner_select on private.payments
  for select to authenticated
  using (
    event_id is not null
    and exists (
      select 1 from public.events e
      where e.id = private.payments.event_id and e.owner_id = auth.uid()
    )
  );

-- El cursor del pull incremental filtra por `updated_at`.
create index if not exists payments_updated_idx on private.payments (updated_at);

grant usage on schema private to authenticated;
grant select on private.payments to authenticated;

-- Superficie de lectura para la Data API. Columnas explícitas: el espejo local
-- no necesita `external_reference` y no se expone nada que la app no use.
create or replace view public.payments
with (security_invoker = true)
as
select
  p.mp_payment_id as id,
  p.event_id,
  p.status,
  p.status_detail,
  p.amount,
  p.currency,
  p.mp_last_updated,
  p.received_at,
  p.updated_at
from private.payments p;

-- Lectura para el dueño autenticado; ni anon ni escrituras de cliente. La RLS
-- de la tabla base ya limita las filas; los grants limitan las operaciones.
revoke all on public.payments from public, anon, authenticated, service_role;
grant select on public.payments to authenticated;

comment on view public.payments is
  'Pagos de Mercado Pago visibles para el dueño del evento (solo lectura, RLS en private.payments).';
