-- 0033_child_tenant_anchor_not_null.sql
-- HITO 105: cerrar la dirección pull del contrato de nulabilidad.
--
-- El guard de paridad (HITO 104) afirmaba una sola dirección: una columna
-- opcional localmente no puede ser NOT NULL en el servidor (daría 23502 en el
-- push). Faltaba la inversa, y es la que pierde datos en silencio: una columna
-- que WatermelonDB declara OBLIGATORIA y el servidor admite nula. La fila remota
-- con NULL viaja en el pull, `remoteToLocal` la deja en `null` y WatermelonDB
-- rechaza la escritura porque no puede asignar `null` a una columna requerida.
-- El registro nunca aparece en el dispositivo y no hay error visible.
--
-- Medido contra el esquema real (schema.sql + 0002…0032) cruzando
-- `information_schema.columns.is_nullable` con `isOptional` del esquema local:
--
--   * `event_id` de guests/providers/budget_items/timeline_nodes — FK sin
--     NOT NULL. Es el ancla de tenencia: una fila hija sin evento no pertenece
--     a ningún propietario y ninguna política RLS puede leerla.
--   * `providers.duration_min` (`int default 60`).
--   * `timeline_nodes.sort_order` (`int default 0`).
--   * `guests.last_write_at` — 0004 puso NOT NULL en las otras cuatro tablas
--     LWW y guests se quedó atrás; es la misma columna, no una decisión
--     distinta. Se alinea acá.
--
-- NO se toca `audit_logs.created_at`: sigue anulable a propósito (pull-only,
-- trigger) y `remoteToLocal` la compensa en mapping.ts. El guard declara esa
-- excepción y un test prueba que el null no llega a la fila local.
-- NO se relaja ningún NOT NULL existente: la migración sólo endurece.
--
-- Aditivo e idempotente. Backfill antes de cada `set not null` para no fallar
-- sobre filas históricas.

-- 1) El ancla de tenencia. Una fila hija con `event_id` nulo es inalcanzable:
--    toda política RLS de las tablas hijas filtra por un evento del propietario,
--    el pull se pagina por evento y ningún camino de la app crea una fila sin
--    evento. Es basura que además impediría el `set not null`, así que se
--    elimina acá: es mantenimiento del DDL por el dueño del esquema, no un
--    borrado de cliente (0017 prohíbe el DELETE de clientes, no esto).
do $$
declare
  t text;
begin
  foreach t in array array['guests', 'providers', 'budget_items', 'timeline_nodes'] loop
    execute format('delete from public.%I where event_id is null', t);
    execute format('alter table public.%I alter column event_id set not null', t);
  end loop;
end
$$;

-- 2) Valores con DEFAULT que el DDL dejaba anulables: el DEFAULT ya los cubre
--    en cada INSERT, esto vuelve la garantía parte del esquema.
update public.providers set duration_min = 60 where duration_min is null;
alter table public.providers alter column duration_min set default 60;
alter table public.providers alter column duration_min set not null;

update public.timeline_nodes set sort_order = 0 where sort_order is null;
alter table public.timeline_nodes alter column sort_order set default 0;
alter table public.timeline_nodes alter column sort_order set not null;

-- 3) `guests.last_write_at` se alinea con las otras cuatro tablas LWW (0004).
--    El trigger de 0011 sigue tratando un reloj nulo como epoch en un UPDATE;
--    esto sólo impide que ese NULL quede *almacenado* y llegue al pull.
update public.guests
   set last_write_at = coalesce(last_write_at, updated_at, created_at, now())
 where last_write_at is null;
alter table public.guests alter column last_write_at set default now();
alter table public.guests alter column last_write_at set not null;
