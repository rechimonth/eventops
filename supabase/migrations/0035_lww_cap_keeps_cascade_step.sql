-- 0035_lww_cap_keeps_cascade_step.sql
-- HITO 114: la cota del reloj LWW no puede borrar el paso "+1 ms" de la cascada.
--
-- 0034 acota la escritura entrante a `clock_timestamp()` cuando viene del futuro.
-- Es la cota correcta contra un reloj envenenado, pero también aplasta el
-- adelanto `greatest(clock_timestamp(), last_write_at + interval '1 millisecond')`
-- que usan 0028/0029/0030 para que la cascada de borrado y `restore_event`
-- ganen sobre lo que escribieron en el mismo instante.
--
-- La consecuencia es una pérdida silenciosa: si el borrado y la restauración
-- caen dentro del mismo tick del reloj, la cota guarda los dos con el MISMO
-- `last_write_at`; el empate contra un tombstone lo gana el tombstone (0011), el
-- trigger devuelve null y `restore_event` no revive nada. Sin error, sin fila
-- rechazada: el evento sigue borrado.
--
-- Medido con PGlite sobre el `enforce_lww()` de 0034 (20 intentos del guion
-- borrar+restaurar dentro de una transacción):
--
--   restauración aplicada:   10
--   restauración DESCARTADA: 10   <- el defecto
--   clock_timestamp() distintos en 1000 llamadas seguidas: 1
--
-- Es decir: la resolución del reloj (1 ms en PGlite/WASM, µs en un Postgres real)
-- no alcanza para que el paso fijo de 1 ms sobreviva a la cota. En un servidor
-- real la ventana es más chica, pero es la misma carrera y el mismo silencio.
--
-- Regla nueva: la cota es `greatest(reloj del servidor, reloj almacenado + 1 ms)`.
--   * sigue sin haber reloj futuro libre: lo que un cliente puede escribir queda
--     a lo sumo 1 ms por delante del reloj guardado, no en 2099;
--   * el paso "+1 ms" de la cascada ya no se pierde, así que la restauración
--     gana siempre por reloj y no depende de que el reloj tenga resolución fina;
--   * una fila ENVENENADA (reloj almacenado en el futuro) sigue contando como
--     epoch, así que su cota es el reloj del servidor y se puede volver a editar.
--
-- Límite honesto: el tope deja de ser "el reloj del servidor" exacto y pasa a ser
-- "el reloj del servidor, o el guardado + 1 ms si eso es mayor". Un cliente
-- malicioso que conozca el reloj guardado puede avanzar como mucho 1 ms por
-- escritura aceptada, en vez de saltar a 2099; no puede congelar la fila porque
-- cualquier escritura real de 1 ms después gana. La pérdida permanente y
-- silenciosa por el futuro sigue cerrada como en 0034.
--
-- Aditivo e idempotente: sólo reemplaza la función. No toca 0002..0034 ni los
-- triggers (ya apuntan a `public.enforce_lww()` por nombre).

create or replace function public.enforce_lww()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  -- `clock_timestamp()` y NO `now()`: dentro de una transacción `now()` queda
  -- congelado (ver 0034).
  server_clock timestamptz := clock_timestamp();
  old_clock timestamptz;
  new_clock timestamptz;
  cap timestamptz;
begin
  -- 1. Reloj ALMACENADO normalizado: el de una fila envenenada por una versión
  --    anterior a 0034 no describe ninguna edición real, así que cuenta como
  --    epoch. Se resuelve antes de la cota porque la cota lo necesita.
  if tg_op = 'UPDATE' then
    old_clock := coalesce(old.last_write_at, 'epoch'::timestamptz);
  else
    old_clock := 'epoch'::timestamptz;
  end if;
  if old_clock > server_clock then
    old_clock := 'epoch'::timestamptz;
  end if;

  -- 2. Cota superior. `null` se deja como está (0011 lo cuenta como epoch).
  --    El `+ 1 ms` es el mismo paso que usa la cascada: sin él la cota aplasta
  --    el desempate y `restore_event` pierde contra su propio tombstone.
  cap := greatest(server_clock, old_clock + interval '1 millisecond');
  if new.last_write_at is not null and new.last_write_at > cap then
    new.last_write_at := cap;
  end if;

  -- 3. En un INSERT no hay nada que comparar: con el reloj acotado la fila no
  --    puede nacer envenenada.
  if tg_op <> 'UPDATE' then
    return new;
  end if;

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

revoke all on function public.enforce_lww() from public;
grant execute on function public.enforce_lww() to authenticated, service_role;
