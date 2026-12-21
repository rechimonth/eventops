-- 0014: providers.depends_on no puede cruzar de inquilino
--
-- Hueco real detectado al revisar 0003/0005: la política de providers valida
-- que la fila cuelgue de un evento propio, pero `depends_on` es un uuid libre.
-- Sin este guard, un usuario A puede:
--   * dejar una referencia a un provider de B (fuga latente para cualquier
--     join futuro sobre depends_on, igual que el caso de 0005),
--   * impedir que B borre su provider: la FK es NO ACTION, así que el borrado
--     de B falla mientras A mantenga la referencia (bloqueo entre inquilinos),
--   * sondear qué UUID de provider existen por el error de FK.
--
-- Se implementa como política RESTRICTIVE a propósito. Las políticas de 0003 y
-- las de miembro de 0010 son permisivas y se combinan con OR: agregar la
-- condición a una sola de ellas la dejaría evitable por la otra (un manager
-- podría colgar su provider del de otro inquilino). Una restrictiva se combina
-- con AND contra todas las permisivas, así que también cubre políticas futuras.
--
-- USING queda en true para que un dueño pueda corregir una fila heredada con
-- depends_on inválido; lo que se exige es que el resultado sea válido.
--
-- El helper es SECURITY DEFINER (mismo patrón que is_event_owner): una política
-- sobre providers que consultara providers recursaría. Solo devuelve un
-- booleano y no expone datos.
--
-- Aditivo e idempotente. No toca 0002..0013.

create or replace function public.provider_in_my_tenant(p_provider uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.providers p
    join public.events e on e.id = p.event_id
    where p.id = p_provider
      and e.owner_id = auth.uid()
  );
$$;

revoke all on function public.provider_in_my_tenant(uuid) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'grant execute on function public.provider_in_my_tenant(uuid) to authenticated';
  end if;
end $$;

drop policy if exists providers_dependency_tenant_insert on public.providers;
create policy providers_dependency_tenant_insert on public.providers
  as restrictive
  for insert to authenticated
  with check (depends_on is null or public.provider_in_my_tenant(depends_on));

drop policy if exists providers_dependency_tenant_update on public.providers;
create policy providers_dependency_tenant_update on public.providers
  as restrictive
  for update to authenticated
  using (true)
  with check (depends_on is null or public.provider_in_my_tenant(depends_on));
