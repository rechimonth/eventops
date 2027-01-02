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
admin_psql "$DB_NAME" -f supabase/migrations/0016_redact_audit_capabilities.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0017_no_client_hard_deletes.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0018_budget_tax_rate_fraction.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0019_atomic_rate_limit.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0020_public_invitation_read.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0021_schedule_rate_limit_prune.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0022_audit_invite_rotation.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0023_prune_job_observability.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0024_webhook_delivery_dedupe.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0025_payments_ledger.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0026_payments_owner_read.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0027_payment_reconcile_cursor.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0028_event_soft_delete_cascade.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0029_event_restore_cascade.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0030_child_restore.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0031_timeline_created_at.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0032_required_timestamps_not_null.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0033_child_tenant_anchor_not_null.sql >/dev/null
admin_psql "$DB_NAME" -f supabase/migrations/0034_lww_clock_sanity.sql >/dev/null
# HITO 114: la cota del reloj LWW conserva el paso "+1 ms" de la cascada.
admin_psql "$DB_NAME" -f supabase/migrations/0035_lww_cap_keeps_cascade_step.sql >/dev/null

echo "[rls] cargando fixtures (2 inquilinos)"
admin_psql "$DB_NAME" -f supabase/tests/seed.sql >/dev/null

echo "[rls] ejecutando aserciones como authenticated/anon"
tester_psql "$DB_NAME" -f supabase/tests/rls_isolation.sql

echo "[rls] OK"
