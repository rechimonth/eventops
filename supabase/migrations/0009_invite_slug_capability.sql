-- 0009_invite_slug_capability.sql
-- HITO 18: el RSVP público necesita un capability slug real por invitado.
--
-- POST /rsvp identifica al invitado por `invite_slug` (nunca por teléfono), pero
-- hasta 0008 el slug era opcional y la app no lo generaba: ningún invitado
-- creado desde la UI tenía enlace público. Esta migración:
--   * rellena los slugs nulos/vacíos o con formato inválido con 128 bits
--     aleatorios (gen_random_uuid, sin extensión extra);
--   * elimina duplicados si un esquema antiguo no tenía la restricción única;
--   * define un DEFAULT para que cualquier insert que omita el slug reciba uno
--     (clientes antiguos o SQL directo siguen funcionando);
--   * garantiza unicidad (índice único) y formato URL-safe 8..64;
--   * lo declara NOT NULL.
--
-- Aditivo e idempotente. No modifica 0002..0008 ni schema.sql.

-- 1) Backfill: nulos, vacíos o fuera de formato -> 128 bits hex.
update public.guests
   set invite_slug = replace(gen_random_uuid()::text, '-', '')
 where invite_slug is null
    or invite_slug = ''
    or invite_slug !~ '^[A-Za-z0-9_-]{8,64}$';

-- 2) Defensivo: si un esquema previo no tenía UNIQUE, romper duplicados.
with ranked as (
  select id, row_number() over (partition by invite_slug order by id) as rn
    from public.guests
)
update public.guests g
   set invite_slug = replace(gen_random_uuid()::text, '-', '')
  from ranked r
 where g.id = r.id and r.rn > 1;

-- 3) Default: todo insert que omita el slug recibe uno aleatorio.
alter table public.guests
  alter column invite_slug set default replace(gen_random_uuid()::text, '-', '');

-- 4) Unicidad (schema.sql ya la declara; se cubre un esquema antiguo).
create unique index if not exists guests_invite_slug_key on public.guests (invite_slug);

-- 5) Formato: exactamente el que valida el backend.
alter table public.guests drop constraint if exists guests_invite_slug_format;
alter table public.guests
  add constraint guests_invite_slug_format
  check (invite_slug ~ '^[A-Za-z0-9_-]{8,64}$');

-- 6) Invariante: sin slug no hay RSVP público.
alter table public.guests alter column invite_slug set not null;
