-- 0017_no_client_hard_deletes.sql
-- La app debe propagar bajas como tombstones (is_deleted=true), nunca como
-- DELETE físico. Se revoca el privilegio SQL a clientes incluso si una policy
-- permisiva de una migración anterior autorizara la operación.
-- La tabla de membresías e invitaciones queda fuera: sus DELETE revocan accesos.

revoke delete on table
  public.events,
  public.guests,
  public.providers,
  public.budget_items,
  public.timeline_nodes,
  public.audit_logs
from public, anon, authenticated;
