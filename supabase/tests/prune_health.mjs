// Rate-limit prune job observability tests (HITO 68).
//
// Runs real PostgreSQL (PGlite, WASM) and applies schema.sql + migrations
// 0002, 0019, 0021 and 0023. Verifies `public.prune_job_health()`:
//   * degrades to 'pg_cron_unavailable' when pg_cron is absent;
//   * reports 'job_missing' when the cron job is not scheduled;
//   * reports healthy 'ok' when scheduled and with no failed runs;
//   * counts consecutive failures and truncates the error message;
//   * recovers to healthy after a success;
//   * reports 'job_inactive' when the job is disabled;
//   * is service_role-only (no anon/authenticated EXECUTE);
//   * is idempotent and never returns the raw command/jobname.
//
// pg_cron is a C extension PGlite cannot load, so the extension API surface
// (cron.job, cron.job_run_details) is stubbed with documented columns. The
// function under test, its privileges and its semantics are all real.
//
// Usage: node supabase/tests/prune_health.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const readSql = (rel) => readFileSync(join(repoRoot, rel), 'utf8');

let passed = 0;
let failed = 0;

function ok(condition, name) {
  if (condition) {
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } else {
    failed += 1;
    console.error(`not ok - ${name}`);
  }
}

const db = new PGlite();
await db.waitReady;

await db.exec(`
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then
      create role anon nologin noinherit;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then
      create role authenticated nologin noinherit;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then
      create role service_role nologin noinherit bypassrls;
    end if;
  end $$;
  create schema if not exists auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
  $$;
  grant usage on schema public to anon, authenticated, service_role;
`);

await db.exec(readSql('supabase/schema.sql'));
await db.exec(readSql('supabase/migrations/0002_soft_delete_lww.sql'));
await db.exec(readSql('supabase/migrations/0019_atomic_rate_limit.sql'));
await db.exec(readSql('supabase/migrations/0021_schedule_rate_limit_prune.sql'));
await db.exec(readSql('supabase/migrations/0023_prune_job_observability.sql'));

async function health() {
  const r = await db.query('select public.prune_job_health() as h');
  const raw = r.rows[0].h;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

// 1) Sin pg_cron: degradación honesta, no excepción.
const noCron = await health();
ok(
  noCron.available === false && noCron.scheduled === false && noCron.healthy === false,
  `HITO 68: without pg_cron reports available=false/healthy=false (got ${JSON.stringify(noCron)})`,
);
ok(noCron.reason === 'pg_cron_unavailable', `HITO 68: reason is pg_cron_unavailable (got ${noCron.reason})`);

// 2) Con pg_cron pero sin job programado.
await db.exec(`
  create schema if not exists cron;
  create table if not exists cron.job (
    jobid serial primary key,
    jobname text,
    schedule text not null,
    command text not null,
    active boolean not null default true,
    database text,
    username text
  );
  create table if not exists cron.job_run_details (
    runid serial primary key,
    jobid bigint references cron.job(jobid),
    status text not null,
    return_message text,
    start_time timestamptz not null default now(),
    end_time timestamptz
  );
`);

const noJob = await health();
ok(
  noJob.available === true && noJob.scheduled === false && noJob.healthy === false,
  `HITO 68: pg_cron present but no job reports scheduled=false (got ${JSON.stringify(noJob)})`,
);
ok(noJob.reason === 'job_missing', `HITO 68: reason is job_missing (got ${noJob.reason})`);

// 3) Job programado, sin ejecuciones todavía => sano.
await db.exec(`
  insert into cron.job (jobname, schedule, command, active)
  values ('eventops-prune-api-rate-limits', '*/15 * * * *',
          'select public.prune_api_rate_limits(172800)', true);
`);
const scheduled = await health();
ok(
  scheduled.scheduled === true && scheduled.active === true && scheduled.healthy === true,
  `HITO 68: scheduled with no runs is healthy (got ${JSON.stringify(scheduled)})`,
);
ok(scheduled.reason === 'ok', `HITO 68: reason is ok when scheduled (got ${scheduled.reason})`);
ok(scheduled.consecutive_failures === 0, 'HITO 68: no failures yet');
ok(scheduled.last_run_at === null, 'HITO 68: last_run_at is null before any run');

// 4) Una ejecución fallida reciente => degradado, error truncado.
const longMsg = 'x'.repeat(500);
await db.exec(`
  insert into cron.job_run_details (jobid, status, return_message, start_time)
  select jobid, 'failed', '${longMsg}', now() - interval '5 minutes'
  from cron.job where jobname = 'eventops-prune-api-rate-limits';
`);
const oneFail = await health();
ok(
  oneFail.healthy === false && oneFail.reason === 'recent_failures',
  `HITO 68: a failed run degrades health (got ${JSON.stringify(oneFail)})`,
);
ok(oneFail.consecutive_failures === 1, `HITO 68: consecutive_failures counts 1 (got ${oneFail.consecutive_failures})`);
ok(oneFail.last_status === 'failed', 'HITO 68: last_status is failed');
ok(
  typeof oneFail.last_error === 'string' && oneFail.last_error.length === 200,
  `HITO 68: last_error is truncated to 200 chars (got ${oneFail.last_error?.length})`,
);

// 5) Más fallos recientes => consecutivos acumulan.
await db.exec(`
  insert into cron.job_run_details (jobid, status, return_message, start_time)
  select jobid, 'failed', 'boom', now() - interval '4 minutes'
  from cron.job where jobname = 'eventops-prune-api-rate-limits';
  insert into cron.job_run_details (jobid, status, return_message, start_time)
  select jobid, 'failed', 'boom', now() - interval '3 minutes'
  from cron.job where jobname = 'eventops-prune-api-rate-limits';
`);
const threeFail = await health();
ok(threeFail.consecutive_failures === 3, `HITO 68: three consecutive failures (got ${threeFail.consecutive_failures})`);

// 6) Un éxito más reciente corta la racha => sano.
await db.exec(`
  insert into cron.job_run_details (jobid, status, return_message, start_time)
  select jobid, 'succeeded', 'ok', now() - interval '1 minute'
  from cron.job where jobname = 'eventops-prune-api-rate-limits';
`);
const recovered = await health();
ok(
  recovered.healthy === true && recovered.reason === 'ok' && recovered.consecutive_failures === 0,
  `HITO 68: a newer success recovers health (got ${JSON.stringify(recovered)})`,
);
ok(recovered.last_status === 'succeeded', 'HITO 68: last_status is succeeded after recovery');

// 7) Job deshabilitado => degradado por job_inactive.
await db.exec(`update cron.job set active = false where jobname = 'eventops-prune-api-rate-limits';`);
const inactive = await health();
ok(
  inactive.healthy === false && inactive.reason === 'job_inactive',
  `HITO 68: a disabled job reports job_inactive (got ${JSON.stringify(inactive)})`,
);

// 8) Privilegios: sonda de backend, no de la app.
const privs = (
  await db.query(`
    select
      has_function_privilege('anon', 'public.prune_job_health()', 'EXECUTE') as anon_exec,
      has_function_privilege('authenticated', 'public.prune_job_health()', 'EXECUTE') as auth_exec,
      has_function_privilege('service_role', 'public.prune_job_health()', 'EXECUTE') as svc_exec,
      has_function_privilege(current_user, 'public.prune_job_health()', 'EXECUTE') as owner_exec
  `)
).rows[0];
ok(
  privs.anon_exec === false && privs.auth_exec === false,
  `HITO 68: anon/authenticated cannot execute the probe (got ${JSON.stringify(privs)})`,
);
ok(privs.svc_exec === true && privs.owner_exec === true, 'HITO 68: service_role and the migration role can execute');

// 9) No filtra el comando ni el nombre del job: solo las claves documentadas.
const expectedKeys = [
  'active', 'available', 'consecutive_failures', 'healthy', 'last_error',
  'last_run_at', 'last_status', 'reason', 'schedule', 'scheduled',
].sort();
const actualKeys = Object.keys(inactive).sort();
ok(
  JSON.stringify(actualKeys) === JSON.stringify(expectedKeys) && !('command' in inactive) && !('jobname' in inactive),
  `HITO 68: returns only documented keys, no command/jobname (got ${actualKeys.join(',')})`,
);

// 10) Re-aplicar 0023 no rompe.
let idempotent = true;
try {
  await db.exec(readSql('supabase/migrations/0023_prune_job_observability.sql'));
} catch (e) {
  idempotent = false;
  console.error(`  replay error: ${e?.message}`);
}
ok(idempotent, 'HITO 68: 0023 can be re-applied (idempotent)');

await db.close();

console.log(`\nPrune health: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
