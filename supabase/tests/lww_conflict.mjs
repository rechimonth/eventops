// LWW enforcement tests (HITO 22).
//
// Runs real PostgreSQL (PGlite, WASM) with Supabase roles/JWT claims and applies
// schema.sql + migrations 0002..0011. Proves that the DATABASE, not only the
// client, resolves Last-Write-Wins on `last_write_at` for the 5 sync tables:
//
//   * older writes are discarded (no matter the arrival order),
//   * on a tie a tombstone wins and cannot be resurrected,
//   * a newer write can resurrect explicitly,
//   * a null clock counts as epoch,
//   * INSERT is never filtered,
//   * it works for the owner, a manager and the service_role (/rsvp) path.
//
// Usage: npm run test:lww   (or: node supabase/tests/lww_conflict.mjs)

import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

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

const T0 = '2024-01-01T00:00:00.000Z';
const T1 = '2024-02-01T00:00:00.000Z';
const T2 = '2024-03-01T00:00:00.000Z';
const T3 = '2024-04-01T00:00:00.000Z';
const BEFORE_T0 = '2023-12-01T00:00:00.000Z';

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

  create or replace function auth.uid()
  returns uuid
  language sql
  stable
  as $$
    select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
  $$;

  grant usage on schema public to anon, authenticated, service_role;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
`);

await db.exec(readSql('supabase/schema.sql'));
await db.exec(readSql('supabase/migrations/0002_soft_delete_lww.sql'));
await db.exec(readSql('supabase/migrations/0003_rls_owner_isolation.sql'));
await db.exec(readSql('supabase/migrations/0004_uniform_sync_columns.sql'));
await db.exec(readSql('supabase/migrations/0005_timeline_provider_tenant_guard.sql'));
await db.exec(readSql('supabase/migrations/0006_server_updated_at.sql'));
await db.exec(readSql('supabase/migrations/0007_cursor_indexes.sql'));
await db.exec(readSql('supabase/migrations/0008_audit_all_entities.sql'));
await db.exec(readSql('supabase/migrations/0009_invite_slug_capability.sql'));
await db.exec(readSql('supabase/migrations/0010_event_members.sql'));
await db.exec(readSql('supabase/migrations/0011_lww_enforcement.sql'));

const rows = async (sql, params = []) => (await db.query(sql, params)).rows;

async function as(role, userId, fn) {
  await db.exec('reset role');
  const claims = userId ? JSON.stringify({ sub: userId, role }) : '';
  await db.query("select set_config('request.jwt.claims', $1, false)", [claims]);
  await db.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claims', '', false)");
  }
}

const A = randomUUID();
const M = randomUUID();
const evA = randomUUID();
const gA = randomUUID();

await db.query(
  `insert into public.events (id, owner_id, name, event_date, last_write_at)
   values ($1, $2, 'Event A', now(), $3)`,
  [evA, A, T0],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, last_write_at, updated_at)
   values ($1, $2, 'v1', $3, $3)`,
  [gA, evA, T0],
);
await db.query(
  `insert into public.event_members (event_id, user_id, role) values ($1, $2, 'manager')`,
  [evA, M],
);

const guest = async () =>
  (await rows('select full_name, is_deleted, last_write_at from public.guests where id = $1', [gA]))[0];

// ---- Trigger installed on every synced table ------------------------------
const triggers = await rows(
  `select c.relname
     from pg_trigger tg
     join pg_class c on c.oid = tg.tgrelid
    where not tg.tgisinternal and tg.tgname like 'trg_%_lww'
    order by c.relname`,
);
ok(
  triggers.map((r) => r.relname).join(',') ===
    'budget_items,events,guests,providers,timeline_nodes',
  '0011 installs the LWW trigger on the 5 synced tables',
);

// ---- Older write is discarded ---------------------------------------------
await as('authenticated', A, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = $2 where id = $3',
    ['v2', T1, gA],
  ),
);
ok((await guest()).full_name === 'v2', 'newer owner write is applied');

await as('authenticated', A, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = $2 where id = $3',
    ['stale', BEFORE_T0, gA],
  ),
);
const afterStale = await guest();
ok(
  afterStale.full_name === 'v2' && new Date(afterStale.last_write_at).toISOString() === T1,
  'older owner write is discarded (row and clock unchanged)',
);

// The trigger fires regardless of role: even a superuser write is filtered.
await db.query(
  'update public.guests set full_name = $1, last_write_at = $2 where id = $3',
  ['super-stale', BEFORE_T0, gA],
);
ok((await guest()).full_name === 'v2', 'stale write is discarded even for a superuser');

// ---- Ties: live vs live (last arrival), tombstone rules -------------------
await as('authenticated', A, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = $2 where id = $3',
    ['v3', T1, gA],
  ),
);
ok((await guest()).full_name === 'v3', 'on a live/live tie the last arrival is applied');

await as('authenticated', A, () =>
  db.query(
    'update public.guests set is_deleted = true, last_write_at = $1 where id = $2',
    [T1, gA],
  ),
);
ok((await guest()).is_deleted === true, 'on a tie a tombstone is applied (delete wins)');

await as('authenticated', A, () =>
  db.query(
    'update public.guests set is_deleted = false, full_name = $1, last_write_at = $2 where id = $3',
    ['resurrect?', T1, gA],
  ),
);
ok((await guest()).is_deleted === true, 'a tie cannot resurrect a tombstone');

await as('authenticated', A, () =>
  db.query(
    'update public.guests set is_deleted = false, full_name = $1, last_write_at = $2 where id = $3',
    ['resurrected', T2, gA],
  ),
);
const resurrected = await guest();
ok(
  resurrected.is_deleted === false && resurrected.full_name === 'resurrected',
  'a strictly newer write can resurrect explicitly',
);

// ---- Null clock counts as epoch -------------------------------------------
await as('authenticated', A, () =>
  db.query('update public.guests set full_name = $1, last_write_at = null where id = $2', [
    'null-clock',
    gA,
  ]),
);
ok((await guest()).full_name === 'resurrected', 'a null clock is treated as epoch (discarded)');

// ---- INSERT is never filtered ---------------------------------------------
const oldInsert = randomUUID();
await as('authenticated', A, () =>
  db.query(
    `insert into public.guests (id, event_id, full_name, last_write_at)
     values ($1, $2, 'inserted with old clock', $3)`,
    [oldInsert, evA, BEFORE_T0],
  ),
);
ok(
  (await rows('select full_name from public.guests where id = $1', [oldInsert])).length === 1,
  'INSERT is accepted regardless of last_write_at',
);

// ---- Manager: same LWW rules ----------------------------------------------
await as('authenticated', M, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = $2 where id = $3',
    ['M stale', T0, gA],
  ),
);
ok((await guest()).full_name === 'resurrected', 'manager stale write is discarded');

await as('authenticated', M, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = $2 where id = $3',
    ['M fresh', T3, gA],
  ),
);
ok((await guest()).full_name === 'M fresh', 'manager newer write is applied');

// ---- service_role (/rsvp): server clock wins over an older edit -----------
await as('service_role', null, () =>
  db.query(
    `update public.guests
        set rsvp_status = 'confirmed', last_write_at = now()
      where id = $1`,
    [gA],
  ),
);
const rsvp = (await rows('select rsvp_status, last_write_at from public.guests where id = $1', [gA]))[0];
ok(
  rsvp.rsvp_status === 'confirmed' && new Date(rsvp.last_write_at).getTime() > Date.parse(T3),
  'service_role /rsvp update (server clock) is applied',
);

// ---- Idempotent ------------------------------------------------------------
let idempotent = true;
try {
  await db.exec(readSql('supabase/migrations/0011_lww_enforcement.sql'));
} catch (error) {
  idempotent = false;
  console.error(error);
}
ok(idempotent, '0011 can be applied twice (idempotent)');

await db.close();

console.log(`\nLWW enforcement: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
