-- HITO 5: `updated_at` pasa a ser autoridad del servidor.
--
-- El pull incremental usa `updated_at > lastPulledAt` como cursor. Hoy lo
-- escribe el cliente (`localToRemote` usa el reloj del dispositivo), así que un
-- equipo con el reloj atrasado inserta filas con `updated_at` en el pasado: los
-- demás dispositivos, cuyo cursor ya avanzó, nunca las traen y el cambio se
-- pierde en silencio. Un reloj adelantado produce el problema inverso (filas
-- futuras que congelan el cursor).
--
-- Fix: un trigger BEFORE INSERT OR UPDATE fuerza `updated_at = now()`. El
-- cliente ya no decide el cursor; solo el servidor.
--
-- `last_write_at` sigue siendo el reloj del cliente a propósito: es el que
-- resuelve el conflicto Last-Write-Wins. Separar ambos relojes es lo que
-- permite que el cursor sea monótono sin perder la semántica de LWW.
--
-- Aditivo e idempotente: no toca 0002/0003/0004/0005.

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  new.updated_at := now();
  return new;
end
$fn$;

do $mig$
declare
  t text;
begin
  foreach t in array array['events', 'guests', 'providers', 'budget_items', 'timeline_nodes'] loop
    execute format('drop trigger if exists %I on public.%I', 'trg_' || t || '_touch_updated_at', t);
    execute format(
      'create trigger %I before insert or update on public.%I '
      'for each row execute function public.touch_updated_at()',
      'trg_' || t || '_touch_updated_at', t
    );
  end loop;
end
$mig$;
