-- 0032_required_timestamps_not_null.sql
-- HITO 102: las fechas que el pull exige no pueden ser nulas.
--
-- Un `created_at` (o el `updated_at` del cursor) nulo no rompe el upsert: la
-- fila viaja y se guarda. Pero es la misma clase de fallo que el `created_at`
-- ausente del HITO 100, por el otro lado:
--
--   * todo modelo local declara esas fechas como obligatorias
--     (`@readonly @date('created_at') createdAt!: Date`), así que una fila
--     remota con NULL deja el registro local incompleto;
--   * el pull incremental usa `updated_at > lastPulledAt` como cursor: una fila
--     con `updated_at` NULL queda invisible para el cursor de todos los equipos.
--
-- Hoy estas columnas ya tienen `default now()`, así que en la práctica nunca
-- quedan nulas; esto lo vuelve una garantía del esquema en vez de una
-- coincidencia, e impide que una escritura explícita con NULL produzca una fila
-- que rompa el pull.
--
-- Aditivo e idempotente. Backfill antes del `set not null` para que la
-- migración no falle sobre filas históricas.
--
-- NO se toca `last_write_at`: 0011 documenta que un `last_write_at` nulo cuenta
-- como epoch (el reloj más viejo) a propósito; forzarlo NOT NULL cambiaría esa
-- semántica de LWW.
-- NO se toca `audit_logs.created_at`: es pull-only y `remoteToLocal` lo
-- compensa en mapping.ts.

do $$
declare
  t text;
begin
  foreach t in array array['events', 'guests', 'providers', 'budget_items', 'timeline_nodes'] loop
    execute format(
      'update public.%I set created_at = coalesce(created_at, updated_at, now()) where created_at is null',
      t
    );
    execute format('alter table public.%I alter column created_at set default now()', t);
    execute format('alter table public.%I alter column created_at set not null', t);
  end loop;
end
$$;

-- `events.updated_at` es la única columna del cursor que el DDL dejaba nula. El
-- trigger de 0006 ya la escribe siempre; esto lo hace obligatorio de verdad.
update public.events
   set updated_at = coalesce(updated_at, last_write_at, now())
 where updated_at is null;
alter table public.events alter column updated_at set default now();
alter table public.events alter column updated_at set not null;
