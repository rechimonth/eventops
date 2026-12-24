// Rate-limit prune scheduling tests (HITO 62).
//
// Runs real PostgreSQL (PGlite, WASM) and applies schema.sql + migrations
// 0002..0021. Verifies:
//   * the migration applies in a database WITHOUT pg_cron (no hard failure);
//   * `ensure_rate_limit_prune_job` is operator-only (no client/backend grant);
//   * argument validation (retention range, cron shape);
//   * job registration is idempotent and the registered command actually
//     prunes with the documented 48 h retention.
//
// pg_cron is a C extension that PGlite cannot load, so the *extension API
// surface* (`cron.job`, `cron.schedule`, `cron.unschedule`) is stubbed with the
// documented pg_cron signatures. That stub is external-extension scaffolding,
// not a mock of EventOps logic: the function under test, the SQL text it
// registers, the retention semantics and the privileges are all real.
//
// Usage: npm run test:prune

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

async function rejectsWith(fn, code, name) {
  try {
    await fn();
    failed += 1;
    console.error(`not ok - ${name} (expected rejection, got success)`);
  } catch (e) {
    const got = e?.code ?? e?.message;
    if (got === code) {
      passed += 1;
      console.log(`ok ${passed} - ${name}`);
    } else {
      failed += 1;
      console.error(`not ok - ${name} (expected ${code}, got ${got})`);
    }
  }
}

async function attempt(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

const db = new PGlite();
await db.waitReady;

// Roles de Supabase, para poder preguntar por privilegios reales.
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

// Sin pg_cron (PGlite): la migración debe aplicar igual y reportarlo.
let applied = true;
try {
  await db.exec(readSql('supabase/migrations/0002_soft_delete_lww.sql'));
  await db.exec(readSql('supabase/migrations/0019_atomic_rate_limit.sql'));
  await db.exec(readSql('supabase/migrations/0021_schedule_rate_limit_prune.sql'));
} catch (e) {
  applied = false;
  console.error(`  apply error: ${e?.message}`);
}
ok(applied, 'HITO 62: 0021 applies in a database without pg_cron');

const noCron = await attempt(() => db.query('select public.ensure_rate_limit_prune_job() as s'));
const status = noCron.ok ? noCron.value.rows[0].s : `error: ${noCron.error}`;
ok(
  status === 'pg_cron_unavailable',
  `HITO 62: reports pg_cron_unavailable instead of failing (got ${status})`,
);

// Privilegios: capacidad de operador, no de la app.
const privs = (
  await db.query(`
    select
      has_function_privilege('anon', 'public.ensure_rate_limit_prune_job(integer, text)', 'EXECUTE') as anon_exec,
      has_function_privilege('authenticated', 'public.ensure_rate_limit_prune_job(integer, text)', 'EXECUTE') as auth_exec,
      has_function_privilege('service_role', 'public.ensure_rate_limit_prune_job(integer, text)', 'EXECUTE') as svc_exec
  `)
).rows[0];
ok(
  privs.anon_exec === false && privs.auth_exec === false && privs.svc_exec === false,
  `HITO 62: no client/backend role can schedule jobs (got ${JSON.stringify(privs)})`,
);
const ownerExec = (
  await db.query(
    `select has_function_privilege(current_user, 'public.ensure_rate_limit_prune_job(integer, text)', 'EXECUTE') as e`,
  )
).rows[0].e;
ok(ownerExec === true, 'HITO 62: the migration role keeps EXECUTE');

// Validación de argumentos.
await rejectsWith(
  () => db.query('select public.ensure_rate_limit_prune_job(60)'),
  '22023',
  'HITO 62: retention below 1 h is rejected',
);
await rejectsWith(
  () => db.query('select public.ensure_rate_limit_prune_job(2592001)'),
  '22023',
  'HITO 62: retention above 30 days is rejected',
);
await rejectsWith(
  () => db.query("select public.ensure_rate_limit_prune_job(172800, '* * *')"),
  '22023',
  'HITO 62: a 3-field schedule is rejected',
);
await rejectsWith(
  () => db.query("select public.ensure_rate_limit_prune_job(172800, 'cada 15 minutos')"),
  '22023',
  'HITO 62: a non-cron schedule is rejected',
);
await rejectsWith(
  () => db.query("select public.ensure_rate_limit_prune_job(172800, '* * * * *; drop table x')"),
  '22023',
  'HITO 62: schedule injection attempt is rejected',
);

// Superficie de pg_cron con sus firmas documentadas.
await db.exec(`
  create schema if not exists cron;
  -- Fiel a pg_cron: los nombres de job NO son únicos (agendar dos veces deja
  -- dos jobs) y unschedule de un job inexistente lanza error.
  create table if not exists cron.job (
    jobid serial primary key,
    jobname text,
    schedule text not null,
    command text not null,
    database text,
    username text
  );
  create or replace function cron.schedule(job_name text, schedule text, command text)
  returns bigint language plpgsql as $f$
  declare v_id bigint;
  begin
    insert into cron.job (jobname, schedule, command, database, username)
    values (job_name, schedule, command, current_database(), current_user)
    returning jobid into v_id;
    return v_id;
  end;
  $f$;
  create or replace function cron.unschedule(job_name text)
  returns boolean language plpgsql as $f$
  declare v_n integer;
  begin
    delete from cron.job where jobname = job_name;
    get diagnostics v_n = row_count;
    if v_n = 0 then
      raise exception 'could not find valid entry for job %', job_name;
    end if;
    return true;
  end;
  $f$;
`);

const firstSchedule = await attempt(() =>
  db.query('select public.ensure_rate_limit_prune_job() as s'),
);
ok(
  firstSchedule.ok && firstSchedule.value.rows[0].s === 'scheduled',
  `HITO 62: schedules the job when pg_cron exists (got ${
    firstSchedule.ok ? firstSchedule.value.rows[0].s : firstSchedule.error
  })`,
);

const jobRows = (await db.query('select jobname, schedule, command from cron.job')).rows;
ok(jobRows.length === 1, `HITO 62: exactly one job is registered (got ${jobRows.length})`);
ok(
  jobRows[0]?.jobname === 'eventops-prune-api-rate-limits',
  `HITO 62: job has the documented name (got ${jobRows[0]?.jobname})`,
);
ok(
  jobRows[0]?.schedule === '*/15 * * * *',
  `HITO 62: job runs every 15 minutes (got ${jobRows[0]?.schedule})`,
);
ok(
  jobRows[0]?.command === 'select public.prune_api_rate_limits(172800)',
  `HITO 62: job command uses the 48 h retention (got ${jobRows[0]?.command})`,
);

// Idempotencia: re-programar con otra retención reemplaza, no duplica.
const reschedule = await attempt(() =>
  db.query("select public.ensure_rate_limit_prune_job(86400, '0 * * * *')"),
);
ok(
  reschedule.ok,
  `HITO 62: re-scheduling does not fail (got ${reschedule.ok ? 'ok' : reschedule.error})`,
);
const replaced = (await db.query('select jobname, schedule, command from cron.job')).rows;
ok(replaced.length === 1, `HITO 62: re-scheduling does not duplicate the job (got ${replaced.length})`);
ok(
  replaced[0]?.command === 'select public.prune_api_rate_limits(86400)'
    && replaced[0]?.schedule === '0 * * * *',
  `HITO 62: re-scheduling updates schedule and retention (got ${JSON.stringify(replaced[0])})`,
);

// El comando registrado poda de verdad, con la retención documentada.
const backTo48h = await attempt(() =>
  db.query('select public.ensure_rate_limit_prune_job(172800)'),
);
ok(
  backTo48h.ok,
  `HITO 62: restoring the 48 h schedule works (got ${backTo48h.ok ? 'ok' : backTo48h.error})`,
);
const staleKey = 'c'.repeat(64);
const freshKey = 'd'.repeat(64);
await db.query(
  `insert into private.api_rate_limits (key_hash, window_started_at, request_count, updated_at) values
     ($1, clock_timestamp() - interval '49 hours', 1, clock_timestamp() - interval '49 hours'),
     ($2, clock_timestamp() - interval '47 hours', 1, clock_timestamp() - interval '47 hours')`,
  [staleKey, freshKey],
);
const registeredCommand = (await db.query('select command from cron.job')).rows[0].command;
await db.exec(registeredCommand);
const survivors = (await db.query('select key_hash from private.api_rate_limits')).rows.map(
  (r) => r.key_hash,
);
ok(!survivors.includes(staleKey), 'HITO 62: the registered job prunes rows older than 48 h');
ok(survivors.includes(freshKey), 'HITO 62: rows inside the 48 h retention survive');

// El job registrado no puede quedar sin dueño capaz de ejecutar la poda: el rol
// que lo programa es el dueño de la función.
const jobUser = (await db.query('select username from cron.job')).rows[0].username;
const jobUserCanPrune = (
  await db.query(
    `select has_function_privilege($1, 'public.prune_api_rate_limits(integer)', 'EXECUTE') as e`,
    [jobUser],
  )
).rows[0].e;
ok(jobUserCanPrune === true, `HITO 62: the scheduling role (${jobUser}) can run the prune`);

// Re-aplicar la migración entera no rompe ni duplica.
let idempotent = true;
try {
  await db.exec(readSql('supabase/migrations/0021_schedule_rate_limit_prune.sql'));
} catch (e) {
  idempotent = false;
  console.error(`  replay error: ${e?.message}`);
}
const afterReplay = (await db.query('select count(*)::int as n from cron.job')).rows[0].n;
ok(
  idempotent && afterReplay === 1,
  `HITO 62: 0021 can be re-applied without duplicating the job (jobs=${afterReplay})`,
);

await db.close();

console.log(`\nPrune schedule: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
