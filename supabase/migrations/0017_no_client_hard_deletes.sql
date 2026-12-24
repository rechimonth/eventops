-- 0017_no_client_hard_deletes.sql
-- HITO 58: el cliente no puede borrar en físico; la baja viaja como tombstone.
--
-- Desde el HITO 9 el protocolo de sync propaga las bajas como
-- `is_deleted = true` (`src/db/sync.ts`, `src/sync/pushBatch.ts`,
-- `src/sync/retryDrain.ts`, `src/db/repository.ts`). Pero 0003 seguía
-- concediendo `DELETE` a `authenticated` y 0003/0010 definían políticas
-- `for delete`, así que un cliente podía borrar la fila en físico. Eso rompe el
-- protocolo de tres maneras:
--   1. resurrección: un dispositivo offline que todavía tiene la fila la vuelve
--      a subir en el próximo push y el registro reaparece;
--   2. pérdida silenciosa: los pares que aún no habían hecho pull nunca ven la
--      baja, porque no hay tombstone que descargar;
--   3. la bitácora deja de ser append-only si se permite borrar auditoría.
--
-- Se revoca el privilegio SQL *y* se eliminan las políticas `for delete`: RLS y
-- GRANT son capas distintas, y una política permisiva futura no debe reabrir el
-- borrado. Sin política de DELETE, un GRANT accidental posterior sigue
-- devolviendo 0 filas (falla cerrado) en vez de borrar.
--
-- `event_members` y `event_invitations` quedan FUERA a propósito: sus DELETE
-- revocan accesos y son intencionales (`src/lib/membersClient.ts`,
-- `src/lib/invitationsClient.ts`).
--
-- `service_role` (solo backend, nunca en la app) conserva `DELETE` para tareas
-- administrativas de purga; salta RLS por BYPASSRLS.
--
-- Consecuencia asumida: la acción `DELETE` de la auditoría deja de ser
-- alcanzable desde clientes. Una baja de cliente se audita como `UPDATE` con
-- `is_deleted = true` en el `diff`, que es exactamente lo que ocurre.
--
-- Aditivo e idempotente. No modifica 0002..0016 ni schema.sql.

-- 1) Fuera las políticas de borrado de las entidades de datos del evento.
do $$
declare
  p record;
begin
  for p in
    select schemaname, tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename in ('events', 'guests', 'providers', 'budget_items',
                         'timeline_nodes', 'audit_logs')
       and cmd = 'DELETE'
  loop
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
  end loop;
end $$;

-- 2) Fuera el privilegio. `public` es un pseudo-rol que siempre existe; los
--    roles nominales se guardan para poder aplicar la migración en un
--    PostgreSQL limpio (mismo patrón que 0003).
revoke delete on table
  public.events,
  public.guests,
  public.providers,
  public.budget_items,
  public.timeline_nodes,
  public.audit_logs
from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke delete on table
      public.events, public.guests, public.providers,
      public.budget_items, public.timeline_nodes, public.audit_logs
    from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke delete on table
      public.events, public.guests, public.providers,
      public.budget_items, public.timeline_nodes, public.audit_logs
    from authenticated;
  end if;

  -- service_role conserva DELETE (purga administrativa desde el backend).
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on table
      public.events, public.guests, public.providers,
      public.budget_items, public.timeline_nodes, public.audit_logs
    to service_role;
  end if;
end $$;
