-- 0011_lww_enforcement.sql
-- HITO 22: Last-Write-Wins aplicado en la base, no solo en el cliente.
--
-- Hasta ahora `resolveConflict()` (src/db/sync.ts) comparaba `last_write_at`
-- únicamente en `pushPull()`, que usan los tests; el camino real de la app
-- (`fullSync` -> WatermelonDB `synchronize`) hace upsert y el servidor aplicaba
-- en orden de llegada. Una edición offline vieja podía pisar una edición más
-- nueva de otro dispositivo.
--
-- Este trigger convierte al servidor en la autoridad de LWW para las 5 tablas
-- sincronizadas. Una escritura con `last_write_at` menor que la almacenada se
-- descarta (BEFORE UPDATE -> return null) y el cliente la recupera en el pull.
--
-- Reglas (empate = mismo `last_write_at`):
--   new < old ............................... descartar (llegó tarde)
--   new = old, old tombstone, new viva ...... descartar (no resucitar)
--   new = old, new tombstone ................ aceptar (el borrado gana)
--   new = old, ambas vivas .................. aceptar (última en llegar)
--   new > old ............................... aceptar (resurrección explícita)
--   last_write_at nulo ...................... cuenta como epoch (el más viejo)
--
-- `updated_at` sigue siendo autoridad del servidor (0006); este trigger solo
-- mira el reloj LWW del cliente. Aditivo e idempotente.

create or replace function public.enforce_lww()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  old_clock timestamptz;
  new_clock timestamptz;
begin
  old_clock := coalesce(old.last_write_at, 'epoch'::timestamptz);
  new_clock := coalesce(new.last_write_at, 'epoch'::timestamptz);

  if new_clock < old_clock then
    return null;
  end if;

  if new_clock = old_clock
     and coalesce(old.is_deleted, false)
     and not coalesce(new.is_deleted, false) then
    return null;
  end if;

  return new;
end
$fn$;

do $mig$
declare
  t text;
begin
  foreach t in array array['events', 'guests', 'providers', 'budget_items', 'timeline_nodes'] loop
    execute format('drop trigger if exists %I on public.%I', 'trg_' || t || '_lww', t);
    execute format(
      'create trigger %I before update on public.%I '
      'for each row execute function public.enforce_lww()',
      'trg_' || t || '_lww', t
    );
  end loop;
end
$mig$;

revoke all on function public.enforce_lww() from public;
grant execute on function public.enforce_lww() to authenticated, service_role;
