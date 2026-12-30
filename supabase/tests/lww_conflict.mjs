// LWW enforcement tests (HITO 22).
//
// Runs real PostgreSQL (PGlite, WASM) with Supabase roles/JWT claims and applies
// schema.sql + migrations 0002..0012. Proves that the DATABASE, not only the
// client, resolves Last-Write-Wins on `last_write_at` for the 5 sync tables:
//
//   * older writes are discarded (no matter the arrival order),
//   * on a tie a tombstone wins and cannot be resurrected,
//   * a newer write can resurrect explicitly,
//   * a null clock counts as epoch,
//   * INSERT is never filtered,
//   * it works for the owner, a manager and the service_role (/rsvp) path,
//   * the public RSVP function (0012) is service_role-only, bumps the clock
//     past a future-dated client clock and marks `last_writer`.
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

  -- HITO 33: replica de auth.jwt() de Supabase (claims completos del JWT).
  create or replace function auth.jwt()
  returns jsonb
  language sql
  stable
  as $$
    select coalesce(
      nullif(current_setting('request.jwt.claim', true), ''),
      nullif(current_setting('request.jwt.claims', true), ''),
      '{}'
    )::jsonb
  $$;

  grant usage on schema public to anon, authenticated, service_role;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  grant execute on function auth.jwt() to anon, authenticated, service_role;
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
await db.exec(readSql('supabase/migrations/0012_rsvp_public_write.sql'));
await db.exec(readSql('supabase/migrations/0013_event_invitations.sql'));
await db.exec(readSql('supabase/migrations/0014_provider_dependency_tenant_guard.sql'));
// HITO 41: reloj de pull para audit_logs.
await db.exec(readSql('supabase/migrations/0015_audit_logs_pull.sql'));
// HITO 57: redacción de capacidades/PII en la bitácora.
await db.exec(readSql('supabase/migrations/0016_redact_audit_capabilities.sql'));
// HITO 58: sin borrado físico para clientes (el sync solo manda tombstones).
await db.exec(readSql('supabase/migrations/0017_no_client_hard_deletes.sql'));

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

// ---- Public RSVP function (0012) ------------------------------------------
const FAR_FUTURE = '2099-01-01T00:00:00.000Z';
const slug = 'rsvp-test-slug-001';
const gR = randomUUID();
const gDeleted = randomUUID();
const gDeadEvent = randomUUID();
const evDead = randomUUID();

await db.query(
  `insert into public.events (id, owner_id, name, event_date, is_deleted, last_write_at)
   values ($1, $2, 'Evento borrado', now(), true, $3)`,
  [evDead, A, T0],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug, dietary, last_write_at)
   values ($1, $2, 'RSVP guest', $3, 'sin sal', $4)`,
  [gR, evA, slug, FAR_FUTURE],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug, is_deleted, last_write_at)
   values ($1, $2, 'Borrado', 'rsvp-test-slug-deleted', true, $3)`,
  [gDeleted, evA, T0],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug, last_write_at)
   values ($1, $2, 'Evento muerto', 'rsvp-test-slug-deadevent', $3)`,
  [gDeadEvent, evDead, T0],
);

const guestRow = async (id) =>
  (
    await rows(
      'select rsvp_status, dietary, last_writer, last_write_at, full_name, is_deleted from public.guests where id = $1',
      [id],
    )
  )[0];

const callRsvp = (s, status, dietary = null) =>
  db.query('select public.rsvp_by_slug($1, $2, $3) as n', [s, status, dietary]);

async function deniedTo(role) {
  try {
    await as(role, null, () => callRsvp(slug, 'confirmed'));
    return false;
  } catch (error) {
    return /permission denied/i.test(String(error?.message ?? error));
  }
}

ok(await deniedTo('anon'), 'anon cannot execute rsvp_by_slug');
ok(await deniedTo('authenticated'), 'authenticated cannot execute rsvp_by_slug');

// HITO 99: el endpoint público dejó de llamar a esta función durante el
// refactor a `createApp` y volvió a hacer un UPDATE directo con el reloj del
// servidor. Con el reloj del cliente adelantado ese UPDATE lo descarta el
// trigger LWW (0 filas) y el endpoint respondía 404: el RSVP se perdía en
// silencio. Queda constancia de por qué el endpoint usa la función.
const directUpdate = await as('service_role', null, () =>
  db.query(
    `update public.guests
        set rsvp_status = 'declined', last_write_at = clock_timestamp()
      where invite_slug = $1 and is_deleted = false
      returning id`,
    [slug],
  ),
);
ok(
  directUpdate.rows.length === 0,
  'HITO 99: a direct UPDATE with the server clock loses to a future client clock (0 rows)',
);
ok(
  (await guestRow(gR)).rsvp_status === 'pending',
  'HITO 99: the discarded UPDATE leaves the RSVP pending (the old endpoint answered 404)',
);

const applied = await as('service_role', null, async () => Number((await callRsvp(slug, 'confirmed', 'vegano')).rows[0].n));
const afterRsvp = await guestRow(gR);
ok(applied === 1, 'rsvp_by_slug updates the guest matched by slug');
ok(
  afterRsvp.rsvp_status === 'confirmed' && afterRsvp.last_writer === 'public:rsvp',
  'rsvp_by_slug writes the status and marks last_writer',
);
ok(
  new Date(afterRsvp.last_write_at).getTime() > Date.parse(FAR_FUTURE),
  'RSVP clock overtakes a future-dated client clock (no silent 404)',
);
ok(
  afterRsvp.full_name === 'RSVP guest' && afterRsvp.dietary === 'vegano',
  'rsvp_by_slug only touches status/dietary/clock/author',
);

await as('service_role', null, () => callRsvp(slug, 'declined', null));
ok((await guestRow(gR)).dietary === 'vegano', 'null dietary keeps the stored value');

await as('service_role', null, () => callRsvp(slug, 'confirmed', 'x'.repeat(300)));
ok((await guestRow(gR)).dietary.length === 200, 'dietary is truncated to 200 chars in SQL');

const unknown = await as('service_role', null, async () => Number((await callRsvp('slug-que-no-existe', 'confirmed')).rows[0].n));
ok(unknown === 0, 'unknown slug updates nothing');

const deleted = await as('service_role', null, async () =>
  Number((await callRsvp('rsvp-test-slug-deleted', 'confirmed')).rows[0].n),
);
ok(deleted === 0 && (await guestRow(gDeleted)).is_deleted === true, 'soft-deleted guest is not resurrected by RSVP');

const deadEvent = await as('service_role', null, async () =>
  Number((await callRsvp('rsvp-test-slug-deadevent', 'confirmed')).rows[0].n),
);
ok(deadEvent === 0 && (await guestRow(gDeadEvent)).rsvp_status === 'pending', 'guest of a deleted event is not updated');

let invalidStatus = false;
try {
  await as('service_role', null, () => callRsvp(slug, 'maybe'));
} catch (error) {
  invalidStatus = String(error?.code ?? '') === '22023';
}
ok(invalidStatus && (await guestRow(gR)).rsvp_status === 'confirmed', 'invalid status raises 22023 and changes nothing');

// LWW sigue mandando después del RSVP: una edición con reloj mayor gana.
await as('authenticated', A, () =>
  db.query('update public.guests set full_name = $1, last_write_at = $2 where id = $3', ['stale', T3, gR]),
);
ok((await guestRow(gR)).full_name === 'RSVP guest', 'client write older than the RSVP clock is discarded');
await as('authenticated', A, () =>
  db.query('update public.guests set full_name = $1, last_write_at = $2 where id = $3', [
    'fresco',
    '2100-01-01T00:00:00.000Z',
    gR,
  ]),
);
ok((await guestRow(gR)).full_name === 'fresco', 'client write newer than the RSVP clock is applied');

// ---- Idempotent ------------------------------------------------------------
let idempotent = true;
try {
  await db.exec(readSql('supabase/migrations/0011_lww_enforcement.sql'));
  await db.exec(readSql('supabase/migrations/0012_rsvp_public_write.sql'));
  await db.exec(readSql('supabase/migrations/0013_event_invitations.sql'));
  await db.exec(readSql('supabase/migrations/0014_provider_dependency_tenant_guard.sql'));
  await db.exec(readSql('supabase/migrations/0015_audit_logs_pull.sql'));
  await db.exec(readSql('supabase/migrations/0016_redact_audit_capabilities.sql'));
// HITO 58: sin borrado físico para clientes (el sync solo manda tombstones).
await db.exec(readSql('supabase/migrations/0017_no_client_hard_deletes.sql'));
} catch (error) {
  idempotent = false;
  console.error(error);
}
ok(idempotent, '0011..0017 can be applied twice (idempotent)');

await db.close();

console.log(`\nLWW enforcement: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
