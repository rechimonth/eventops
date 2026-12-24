-- HITO 41: la bitácora de auditoría también se sincroniza (pull-only).
--
-- 0008 ya audita todas las entidades y 0003/0010 permiten leer la bitácora al
-- propietario y a los colaboradores del evento. Pero la tabla no existía en el
-- espejo local: `src/audit/AuditList.tsx` consultaba Supabase directo (sin red
-- no mostraba nada) y nunca se montó. Para traerla con el pull incremental hace
-- falta el mismo reloj que usan las demás tablas: el pull pagina por
-- `updated_at` (0007).
--
-- Sigue siendo append-only: NO se agregan `is_deleted` ni `last_write_at`, y no
-- se crea ninguna política de INSERT/UPDATE/DELETE. El único escritor continúa
-- siendo el trigger SECURITY DEFINER de 0008; los clientes solo leen.
--
-- Aditivo e idempotente. No modifica 0002..0014 ni schema.sql.

alter table public.audit_logs
  add column if not exists updated_at timestamptz not null default now();

-- Las filas históricas conservan el reloj de su creación. Sin este backfill el
-- `default now()` de la migración las fecharía "ahora" y un dispositivo nuevo
-- pediría solo lo posterior, perdiendo toda la auditoría previa.
update public.audit_logs
   set updated_at = coalesce(created_at, updated_at)
 where updated_at is null
    or updated_at > coalesce(created_at, updated_at);

-- Pull incremental por evento, igual que idx_*_sync de 0004.
create index if not exists idx_audit_logs_sync
  on public.audit_logs(event_id, updated_at);
