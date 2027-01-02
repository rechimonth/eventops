-- 0034_lww_clock_sanity.sql
-- HITO 113: el reloj LWW ya no puede venir del futuro.
--
-- `enforce_lww` (0011) compara `last_write_at` de dos dispositivos y descarta la
-- escritura con el reloj menor. Es la semántica correcta para una edición
-- offline vieja, pero no tenía cota superior: el reloj del cliente es libre.
--
-- Un teléfono con la hora adelantada (o un colaborador que mande 2099 a
-- propósito) escribía una fila con `last_write_at` en el futuro, y desde ahí
-- TODA escritura posterior de cualquier dispositivo con la hora correcta
-- comparaba menor y se descartaba. `enforce_lww` devuelve null, así que no hay
-- error que ver: el upsert del cliente responde éxito, WatermelonDB marca la
-- fila como sincronizada y la edición desaparece. Verificado en PostgreSQL real
-- con la cadena completa de migraciones:
--
--   dispositivo B (reloj 2099) -> 1 fila, last_write_at = 2099-01-01
--   dispositivo A (reloj real)  -> 0 filas, sin error, dato perdido
--   insert con 2099             -> aceptado: esa fila nace sin poder editarse
--
-- Regla nueva: el futuro no es un reloj LWW válido.
--   * la escritura entrante con reloj futuro se acota a `now()` (el servidor),
--     así se guarda con un valor comparable y no envenena la fila;
--   * el reloj ALMACENADO en el futuro tampoco es válido: se lo trata como
--     epoch, de modo que una fila envenenada por la versión anterior se puede
--     volver a editar en vez de quedar congelada para siempre;
--   * INSERT también pasa por acá: una fila que nace con reloj futuro es la
--     misma trampa, y hasta ahora no había trigger de INSERT;
--   * el resto de las reglas de 0011 queda igual (empate, tombstone, null =
--     epoch).
--
-- Límite honesto: un reloj ATRASADO sigue perdiendo sus ediciones frente a una
-- escritura más nueva. Eso es LWW por reloj de cliente y no cambia acá; lo que
-- se cierra es la pérdida permanente y silenciosa causada por el futuro.
--
-- Aditivo e idempotente: no toca 0002..0033.

create or replace function public.enforce_lww()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  -- `clock_timestamp()` y NO `now()`: dentro de una transacción `now()` queda
  -- congelado, y entonces acotar a `now()` borraría el adelanto "+1 ms" que
  -- usan 0028/0029/0030 para que una cascada o una restauración ganen sobre lo
  -- que escribieron hace un instante (verificado: rompía `restore_event`).
  server_clock timestamptz := clock_timestamp();
  old_clock timestamptz;
  new_clock timestamptz;
begin
  -- 1. Cota superior. Un reloj futuro no es un dato del cliente: se acota al
  --    reloj del servidor. `null` se deja como está (0011 lo cuenta como epoch,
  --    y acá no se cambia esa semántica).
  if new.last_write_at is not null and new.last_write_at > server_clock then
    new.last_write_at := server_clock;
  end if;

  -- 2. En un INSERT no hay nada que comparar: con el reloj ya acotado, la fila
  --    no puede nacer envenenada.
  if tg_op <> 'UPDATE' then
    return new;
  end if;

  new_clock := coalesce(new.last_write_at, 'epoch'::timestamptz);
  old_clock := coalesce(old.last_write_at, 'epoch'::timestamptz);

  -- 3. Un reloj almacenado en el futuro viene de una versión anterior a este
  --    hito: no describe ninguna edición real, así que cuenta como epoch. Sin
  --    esto, el arreglo de arriba no serviría de nada sobre filas ya envenenadas
  --    (su escritura nueva, ahora legítima, seguiría perdiendo).
  if old_clock > server_clock then
    old_clock := 'epoch'::timestamptz;
  end if;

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

-- El trigger pasa a cubrir INSERT además de UPDATE. Se reemplaza por nombre
-- (0011 solo lo creó para UPDATE) sin editar la migración histórica.
do $mig$
declare
  t text;
begin
  foreach t in array array['events', 'guests', 'providers', 'budget_items', 'timeline_nodes'] loop
    execute format('drop trigger if exists %I on public.%I', 'trg_' || t || '_lww', t);
    execute format(
      'create trigger %I before insert or update on public.%I '
      'for each row execute function public.enforce_lww()',
      'trg_' || t || '_lww', t
    );
  end loop;
end
$mig$;

-- Reparación de las filas que ya quedaron con reloj futuro. El UPDATE tiene que
-- esquivar el trigger LWW (si no, la propia reparación sería descartada por
-- comparar menor). Se desactiva SOLO ese trigger: `trg_*_touch_updated_at`
-- (0006) sigue activo, así `updated_at` avanza y todos los dispositivos vuelven
-- a traer la fila en el próximo pull con el reloj corregido.
do $fix$
declare
  t text;
begin
  foreach t in array array['events', 'guests', 'providers', 'budget_items', 'timeline_nodes'] loop
    execute format('alter table public.%I disable trigger %I', t, 'trg_' || t || '_lww');
    execute format(
      'update public.%I set last_write_at = clock_timestamp() where last_write_at > clock_timestamp()',
      t
    );
    execute format('alter table public.%I enable trigger %I', t, 'trg_' || t || '_lww');
  end loop;
end
$fix$;
