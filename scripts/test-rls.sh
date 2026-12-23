#!/usr/bin/env bash
# RLS isolation test runner.
#
# Local (default): spins a throwaway PostgreSQL cluster in a temp dir.
# CI / external:   EVENTOPS_USE_EXTERNAL_PG=true + PG* env vars.
#
# Applies supabase/schema.sql + migrations, seeds two tenants, then runs
# supabase/tests/rls_isolation.sql as the NON-superuser `rls_tester` role.
# Exits non-zero if any assertion leaks data across tenants.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

DB_NAME="${RLS_DB_NAME:-eventops_rls_test}"
ADMIN_USER="${ADMIN_PGUSER:-postgres}"
ADMIN_PASSWORD="${ADMIN_PGPASSWORD:-${PGPASSWORD:-}}"
TESTER_PASSWORD="test"

STARTED_LOCAL=0
PG_TMP=""

cleanup() {
  if [[ "$STARTED_LOCAL" == "1" && -n "$PG_TMP" ]]; then
    pg_ctl -D "$PG_TMP/data" -m immediate stop >/dev/null 2>&1 || true
    rm -rf "$PG_TMP"
  fi
}
trap cleanup EXIT

if [[ "${EVENTOPS_USE_EXTERNAL_PG:-false}" != "true" ]]; then
  if ! command -v initdb >/dev/null 2>&1; then
    PG_BIN_DIR="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)"
    if [[ -z "$PG_BIN_DIR" ]]; then
      echo "ERROR: initdb no encontrado. Instalá postgresql o usá EVENTOPS_USE_EXTERNAL_PG=true." >&2
      exit 1
    fi
    export PATH="$PG_BIN_DIR:$PATH"
  fi

  PG_TMP="$(mktemp -d /tmp/eventops-rls.XXXXXX)"
  initdb -D "$PG_TMP/data" -U "$ADMIN_USER" --auth=trust >/dev/null
  pg_ctl -D "$PG_TMP/data" \
    -o "-p 55432 -k $PG_TMP -c listen_addresses=''" \
    -l "$PG_TMP/server.log" start >/dev/null
  STARTED_LOCAL=1
  export PGHOST="$PG_TMP"
  export PGPORT=55432
  echo "[rls] clúster temporal en $PG_TMP (puerto 55432)"
else
  echo "[rls] usando PostgreSQL externo ${PGHOST:-localhost}:${PGPORT:-5432}"
fi

admin_psql() {
  PGPASSWORD="$ADMIN_PASSWORD" psql -v ON_ERROR_STOP=1 -U "$ADMIN_USER" -d "$1" "${@:2}"
}

tester_psql() {
  PGPASSWORD="$TESTER_PASSWORD" psql -v ON_ERROR_STOP=1 -U rls_tester -d "$1" "${@:2}"
}

echo "[rls] recreando base $DB_NAME"
admin_psql postgres -c "drop database if exists $DB_NAME;" >/dev/null
admin_psql postgres -c "create database $DB_NAME;" >/dev/null

echo "[rls] bootstrap de roles + auth.uid()"
admin_psql "$DB_NAME" -f supabase/tests/bootstrap.sql >/dev/null

echo "[rls] aplicando schema + migraciones"
admin_psql "$DB_NAME" -f supabase/schema.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0002_soft_delete_lww.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0003_rls_owner_isolation.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0004_uniform_sync_columns.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0005_timeline_provider_tenant_guard.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0006_server_updated_at.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0007_cursor_indexes.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0008_audit_all_entities.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0009_invite_slug_capability.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0010_event_members.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0011_lww_enforcement.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0012_rsvp_public_write.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0013_event_invitations.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0014_provider_dependency_tenant_guard.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0015_audit_logs_pull.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0016_mercadopago_webhook_events.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0017_no_client_hard_deletes.sql >/dev/null

# Regresión de IVA legacy: simula el esquema anterior (porcentaje 21 / 10.5),
# ejecuta la migración de normalización y comprueba las fracciones resultantes.
admin_psql "$DB_NAME" -c "alter table public.budget_items drop constraint if exists budget_items_tax_rate_fraction_check; alter table public.budget_items drop constraint if exists budget_items_tax_rate_check; alter table public.budget_items alter column tax_rate type numeric(7,2) using round(tax_rate * 100, 2); alter table public.budget_items alter column tax_rate set default 21.00;" >/dev/null
admin_psql "$DB_NAME" -c "insert into public.events(id, owner_id, name, event_date) values ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'abababab-abab-4aba-8aba-abababababab', 'VAT legacy test', now()); insert into public.budget_items(id,event_id,concept,amount,tax_rate) values ('b0000000-0000-4000-8000-000000000021','eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee','VAT 21',1000,21),('b0000000-0000-4000-8000-000000000105','eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee','VAT 10.5',1000,10.5);" >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0018_budget_tax_rate_fraction.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0019_redact_audit_capabilities.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0020_backend_reliability.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0021_public_invitation_read.sql >/dev/null
VAT_21="$(admin_psql "$DB_NAME" -At -c "select tax_rate::text from public.budget_items where id = 'b0000000-0000-4000-8000-000000000021'")"
VAT_105="$(admin_psql "$DB_NAME" -At -c "select tax_rate::text from public.budget_items where id = 'b0000000-0000-4000-8000-000000000105'")"
[[ "$VAT_21" == "0.2100" && "$VAT_105" == "0.1050" ]] || {
  echo "ERROR: IVA legacy no normalizado (21=$VAT_21, 10.5=$VAT_105)" >&2
  exit 1
}
echo "[rls] VAT legacy normalization OK"

echo "[rls] comprobando permisos del RPC de invitación pública"
INVITATION_RPC_PERMS="$(admin_psql "$DB_NAME" -At -F '|' -c "select has_function_privilege('anon', 'public.guest_invitation_by_slug(text)', 'EXECUTE'), has_function_privilege('authenticated', 'public.guest_invitation_by_slug(text)', 'EXECUTE'), has_function_privilege('service_role', 'public.guest_invitation_by_slug(text)', 'EXECUTE')")"
[[ "$INVITATION_RPC_PERMS" == "f|f|t" ]] || {
  echo "ERROR: guest_invitation_by_slug tiene permisos incorrectos ($INVITATION_RPC_PERMS)" >&2
  exit 1
}
echo "[rls] RPC de invitación: anon/authenticated denied, service_role allowed"


echo "[rls] cargando fixtures (2 inquilinos)"
admin_psql "$DB_NAME" -f supabase/tests/seed.sql >/dev/null

echo "[rls] smoke test de lectura pública limitada por capability"
admin_psql "$DB_NAME" -c "insert into public.events(id, owner_id, name, event_date, venue) values ('d0000000-0000-4000-8000-000000000021','d1000000-0000-4000-8000-000000000021','Public invitation smoke','2027-04-10T18:00:00Z','Smoke venue'); insert into public.guests(id,event_id,full_name,invite_slug,phone,dietary,table_id,rsvp_status) values ('d2000000-0000-4000-8000-000000000021','d0000000-0000-4000-8000-000000000021','Public Guest','public-read-smoke-0001','+54 11 5555 1234','private diet','M1','pending');" >/dev/null
INVITATION_FIELDS="$(admin_psql "$DB_NAME" -At -c "set role service_role; select string_agg(key, ',' order by key) from (select jsonb_object_keys(to_jsonb(row_value)) as key from public.guest_invitation_by_slug('public-read-smoke-0001') row_value) fields; reset role;" | grep -Fx "event_date,event_name,guest_name,rsvp_status,table_id,venue" | tail -n 1 || true)"
[[ "$INVITATION_FIELDS" == "event_date,event_name,guest_name,rsvp_status,table_id,venue" ]] || {
  echo "ERROR: la lectura RSVP expone columnas inesperadas ($INVITATION_FIELDS)" >&2
  exit 1
}
INVITATION_MISSING="$(admin_psql "$DB_NAME" -At -c "set role service_role; select count(*) from public.guest_invitation_by_slug('missing-public-capability'); reset role;" | grep -E '^[0-9]+
echo "[rls] ejecutando aserciones como authenticated/anon"
tester_psql "$DB_NAME" -f supabase/tests/rls_isolation.sql

echo "[rls] OK"
 | tail -n 1)"
[[ "$INVITATION_MISSING" == "0" ]] || {
  echo "ERROR: una capability inexistente devolvió una invitación" >&2
  exit 1
}
echo "[rls] lectura RSVP limitada a las seis columnas allowlist"


echo "[rls] ejecutando aserciones como authenticated/anon"
tester_psql "$DB_NAME" -f supabase/tests/rls_isolation.sql

echo "[rls] OK"
