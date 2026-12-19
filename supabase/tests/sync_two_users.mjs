// Two-user sync integration tests for EventOps (HITO 5).
//
// Runs real PostgreSQL (PGlite, WASM) with real roles/JWT claims, then drives the
// REAL sync code (`pushPull` from src/db/sync.ts and `splitRemoteRows` from
// src/sync/mapping.ts, compiled to .test-build by tsconfig.sync-test.json).
//
// It proves, with two independent owners:
//   * pull isolation (RLS filters the remote read),
//   * push isolation (A cannot insert into / overwrite B's rows),
//   * LWW (older local does not overwrite newer remote),
//   * tombstone propagation and the "resurrection" edge (a stale local copy must
//     not revive a row that another device soft-deleted).
//
// Usage: npm run test:sync:pg

import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pushPull } = require('../../.test-build/src/db/sync.js');
const { splitRemoteRows } = require('../../.test-build/src/sync/mapping.js');
const { classifySyncError } = require('../../.test-build/src/sync/syncErrors.js');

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

async function rejects(fn, name) {
  try {
    await fn();
    failed += 1;
    console.error(`not ok - ${name} (expected rejection, got success)`);
    return null;
  } catch (error) {
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
    return error;
  }
}

const db = new PGlite();
await db.waitReady;

// ---- Supabase-compatible auth emulation -----------------------------------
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

// HITO 20: membresías por evento.
await db.exec(readSql('supabase/migrations/0010_event_members.sql'));

// HITO 22: LWW aplicado en la base.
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

const SAFE_COL = /^[a-z_][a-z0-9_]*$/;

function pgError(error) {
  return {
    code: error?.code,
    message: error?.message ?? String(error),
    details: error?.detail,
    hint: error?.hint,
    status: error?.code === '42501' ? 403 : undefined,
  };
}

// Emula el upsert de PostgREST: INSERT ... ON CONFLICT (id) DO UPDATE, siempre
// bajo el rol/claims del usuario para que RLS aplique en ambas ramas.
async function upsertRow(table, row) {
  const cols = Object.keys(row).filter((c) => SAFE_COL.test(c));
  if (!cols.includes('id')) throw new Error('upsert without id');
  const quoted = cols.map((c) => `"${c}"`).join(', ');
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  const updates = cols
    .filter((c) => c !== 'id')
    .map((c) => `"${c}" = excluded."${c}"`)
    .join(', ');
  const sql = updates
    ? `insert into public.${table} (${quoted}) values (${placeholders}) on conflict ("id") do update set ${updates}`
    : `insert into public.${table} (${quoted}) values (${placeholders}) on conflict ("id") do nothing`;
  await db.query(sql, cols.map((c) => row[c]));
}

// Adaptador SyncClient real sobre PGlite: cada operación corre como el usuario.
function pgClient(userId, role = 'authenticated') {
  return {
    from(table) {
      if (!/^[a-z_]+$/.test(table)) throw new Error(`unsafe table ${table}`);
      return {
        async select() {
          try {
            const data = await as(role, userId, () => rows(`select * from public.${table}`));
            return { data, error: null };
          } catch (error) {
            return { data: null, error: pgError(error) };
          }
        },
        async upsert(input) {
          const list = Array.isArray(input) ? input : [input];
          try {
            for (const row of list) {
              await as(role, userId, () => upsertRow(table, row));
            }
            return { error: null };
          } catch (error) {
            return { error: pgError(error) };
          }
        },
      };
    },
  };
}

// ---- Fixtures: two independent owners -------------------------------------
const A = randomUUID();
const B = randomUUID();
const evA = randomUUID();
const evB = randomUUID();
const gA = randomUUID();
const gB = randomUUID();

const T0 = '2024-01-01T00:00:00.000Z';
const T1 = '2024-02-01T00:00:00.000Z';
const T2 = '2024-03-01T00:00:00.000Z';
const T3 = '2024-04-01T00:00:00.000Z';
const T4 = '2024-05-01T00:00:00.000Z';
const T5 = '2024-06-01T00:00:00.000Z';
const T6 = '2024-07-01T00:00:00.000Z';
const ms = (iso) => Date.parse(iso);

await db.query(
  `insert into public.events (id, owner_id, name, event_date, last_write_at, updated_at)
   values ($1, $2, 'Event A', now(), $3, $3), ($4, $5, 'Event B', now(), $3, $3)`,
  [evA, A, T0, evB, B],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, last_write_at, updated_at)
   values ($1, $2, 'Guest A', $3, $3), ($4, $5, 'Guest B', $3, $3)`,
  [gA, evA, T0, gB, evB],
);

function localGuest(id, eventId, fullName, iso, overrides = {}) {
  return {
    id,
    event_id: eventId,
    full_name: fullName,
    rsvp_status: 'pending',
    is_deleted: false,
    last_write_at: ms(iso),
    created_at: ms(iso),
    updated_at: ms(iso),
    ...overrides,
  };
}

const ids = (list) => list.map((r) => r.id).sort();

// ---- Pull isolation --------------------------------------------------------
const pullA = await pushPull(pgClient(A), 'guests', [], {});
ok(ids(pullA.pulled).join() === gA, 'A pulls only its own guest');
ok(pullA.remote === 1, 'A remote read is scoped to 1 row by RLS');

const pullB = await pushPull(pgClient(B), 'guests', [], {});
ok(ids(pullB.pulled).join() === gB, 'B pulls only its own guest');

const eventsA = await pushPull(pgClient(A), 'events', [], {});
ok(ids(eventsA.pulled).join() === evA, 'A pulls only its own events');

// ---- A can push into its own tenant ---------------------------------------
const newGuest = randomUUID();
const pushOwn = await pushPull(
  pgClient(A),
  'guests',
  [localGuest(newGuest, evA, 'New A guest', T1)],
  { now: T1, writer: A },
);
ok(pushOwn.pushed === 1, 'A pushes a new guest into its own event');
const storedNew = await rows('select event_id from public.guests where id = $1', [newGuest]);
ok(storedNew.length === 1 && storedNew[0].event_id === evA, 'new guest persisted under event A');
const bSeesNew = await as('authenticated', B, () =>
  rows('select id from public.guests where id = $1', [newGuest]),
);
ok(bSeesNew.length === 0, 'B cannot see the guest A created');

// ---- Cross-tenant push is blocked by RLS ----------------------------------
const intruder = randomUUID();
const insertErr = await rejects(
  () =>
    pushPull(pgClient(A), 'guests', [localGuest(intruder, evB, 'Intruder', T1)], {
      now: T1,
      writer: A,
    }),
  'A cannot push a guest into B event',
);
ok(
  classifySyncError(insertErr).kind === 'forbidden',
  'RLS rejection is classified as forbidden (not offline)',
);
const intruderStored = await rows('select 1 from public.guests where id = $1', [intruder]);
ok(intruderStored.length === 0, 'intruder row was not stored');

const overwriteErr = await rejects(
  () =>
    pushPull(pgClient(A), 'guests', [localGuest(gB, evB, 'Hijacked', T4)], {
      now: T4,
      writer: A,
    }),
  'A cannot overwrite a guest owned by B',
);
ok(classifySyncError(overwriteErr).kind === 'forbidden', 'overwrite attempt is forbidden');
const guestB = await rows('select full_name from public.guests where id = $1', [gB]);
ok(guestB[0].full_name === 'Guest B', "B's guest is unchanged");

const fakeEvent = randomUUID();
const fakeEventRow = {
  id: fakeEvent,
  owner_id: B,
  name: 'Fake event',
  event_date: ms(T1),
  mode: 'zen',
  guest_count: 0,
  is_deleted: false,
  last_write_at: ms(T1),
  created_at: ms(T1),
  updated_at: ms(T1),
};
await rejects(
  () => pushPull(pgClient(A), 'events', [fakeEventRow], { now: T1, writer: A }),
  'A cannot create an event owned by B',
);

// Event without owner_id: the DB default (auth.uid()) assigns the real owner.
const autoEvent = randomUUID();
const autoRow = {
  id: autoEvent,
  name: 'Auto event',
  event_date: ms(T1),
  mode: 'zen',
  guest_count: 0,
  is_deleted: false,
  last_write_at: ms(T1),
  created_at: ms(T1),
  updated_at: ms(T1),
};
const autoPush = await pushPull(pgClient(A), 'events', [autoRow], { now: T1, writer: A });
const autoStored = await rows('select owner_id from public.events where id = $1', [autoEvent]);
ok(
  autoPush.pushed === 1 && autoStored[0].owner_id === A,
  'event without owner_id defaults to auth.uid()',
);

// ---- Last-Write-Wins -------------------------------------------------------
await db.query(
  'update public.guests set full_name = $1, last_write_at = $2, updated_at = $2 where id = $3',
  ['Remote A', T3, gA],
);

const stale = await pushPull(
  pgClient(A),
  'guests',
  [localGuest(gA, evA, 'Stale A', T2)],
  { now: T2, writer: A },
);
ok(stale.pushed === 0, 'older local change is not pushed (remote wins)');
const afterStale = await rows('select full_name from public.guests where id = $1', [gA]);
ok(afterStale[0].full_name === 'Remote A', 'remote newer value is preserved');

const fresh = await pushPull(
  pgClient(A),
  'guests',
  [localGuest(gA, evA, 'Fresh A', T4)],
  { now: T4, writer: A },
);
ok(fresh.pushed === 1, 'newer local change is pushed');
const afterFresh = await rows('select full_name from public.guests where id = $1', [gA]);
ok(afterFresh[0].full_name === 'Fresh A', 'newer local value reached the server');

// ---- Tombstones: propagation and no resurrection --------------------------
await db.query(
  'update public.guests set is_deleted = true, last_write_at = $1, updated_at = $1 where id = $2',
  [T5, gA],
);

const resurrection = await pushPull(
  pgClient(A),
  'guests',
  [localGuest(gA, evA, 'Resurrect me', T4)],
  { now: T4, writer: A },
);
ok(resurrection.pushed === 0, 'stale local copy cannot resurrect a remote tombstone');
const afterResurrection = await rows('select is_deleted from public.guests where id = $1', [gA]);
ok(afterResurrection[0].is_deleted === true, 'remote tombstone stays deleted');

const tie = await pushPull(
  pgClient(A),
  'guests',
  [localGuest(gA, evA, 'Tie', T5)],
  { now: T5, writer: A },
);
ok(tie.pushed === 0, 'on a clock tie, the tombstone wins');

const deletePush = await pushPull(
  pgClient(A),
  'guests',
  [localGuest(gA, evA, 'Fresh A', T6, { is_deleted: true })],
  { now: T6, writer: A },
);
ok(deletePush.pushed === 1, 'local soft delete is pushed as is_deleted=true');
const afterDelete = await rows(
  'select is_deleted, count(*) over ()::int as n from public.guests where id = $1',
  [gA],
);
ok(afterDelete.length === 1 && afterDelete[0].is_deleted === true, 'row is a tombstone, not removed');
ok(afterDelete[0].n === 1, 'no physical DELETE was issued');

// The pull partitions the tombstone as `deleted`, never as a live row.
const rawA = await as('authenticated', A, () => rows('select * from public.guests'));
const split = splitRemoteRows('guests', rawA, new Set([gA, newGuest]));
ok(split.deleted.includes(gA), 'tombstone is listed in the pull as deleted');
ok(
  ![...split.created, ...split.updated].some((r) => r.id === gA),
  'tombstone is not offered as a live row',
);

// B never sees A's rows, not even tombstones.
const rawB = await as('authenticated', B, () => rows('select * from public.guests'));
ok(!rawB.some((r) => r.id === gA || r.id === newGuest), "B never sees A's rows or tombstones");

// Incremental pull: el cursor es updated_at del servidor, así que un cursor en
// el futuro no devuelve nada (con overlap 0 = cursor estricto).
const sincePull = await pushPull(pgClient(A), 'guests', [], {
  since: Date.now() + 60_000,
  overlapMs: 0,
});
ok(sincePull.pulled.length === 0, 'since watermark filters rows older than the cursor');

// HITO 5: el reloj del dispositivo ya no mueve el cursor. Un equipo con el reloj
// atrasado empuja con `now` en 2001; el servidor igual sella updated_at.
const skewGuest = randomUUID();
await pushPull(
  pgClient(A),
  'guests',
  [localGuest(skewGuest, evA, 'Reloj atrasado', '2001-01-01T00:00:00.000Z')],
  { now: '2001-01-01T00:00:00.000Z', writer: A },
);
const skewRow = await rows(
  'select updated_at, last_write_at from public.guests where id = $1',
  [skewGuest],
);
ok(
  new Date(skewRow[0].updated_at).getTime() > Date.parse('2002-01-01T00:00:00Z'),
  'server ignores a past updated_at from the client (cursor cannot be skewed)',
);
ok(
  new Date(skewRow[0].last_write_at).getTime() === Date.parse('2001-01-01T00:00:00.000Z'),
  'last_write_at stays client-owned (LWW clock preserved)',
);

// ---- HITO 8: la ventana de solape cubre un commit fuera de orden -----------
// `updated_at = now()` fija el inicio de la transacción, no el commit. Simulamos
// una transacción que arrancó antes del cursor pero commiteó después: su fila
// queda con `updated_at` ANTERIOR al cursor que otro dispositivo ya avanzó.
const cursor = Date.now();
const lateId = randomUUID();
const lateUpdatedAt = new Date(cursor - 60_000).toISOString(); // 1 min antes
await db.exec('alter table public.guests disable trigger trg_guests_touch_updated_at');
try {
  await db.query(
    `insert into public.guests (id, event_id, full_name, last_write_at, updated_at)
     values ($1, $2, 'Late commit', $3, $3)`,
    [lateId, evA, lateUpdatedAt],
  );
} finally {
  await db.exec('alter table public.guests enable trigger trg_guests_touch_updated_at');
}

const strictLate = await pushPull(pgClient(A), 'guests', [], {
  since: cursor,
  overlapMs: 0,
});
ok(
  !strictLate.pulled.some((r) => r.id === lateId),
  'strict cursor misses a late-committed row (commit-order race reproduced)',
);

const windowLate = await pushPull(pgClient(A), 'guests', [], { since: cursor });
ok(
  windowLate.pulled.some((r) => r.id === lateId),
  'overlap window recovers the late-committed row',
);

// ---- HITO 20: colaboración por sync ---------------------------------------
const M = randomUUID();
const gShared = randomUUID();
await db.query(
  `insert into public.event_members (event_id, user_id, role) values ($1, $2, 'manager')`,
  [evA, M],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, last_write_at, updated_at)
   values ($1, $2, 'Shared guest', $3, $3)`,
  [gShared, evA, T6],
);

const pullM = await pushPull(pgClient(M), 'events', [], {});
ok(ids(pullM.pulled).join() === evA, 'manager M pulls the shared event');

const pullMG = await pushPull(pgClient(M), 'guests', [], {});
ok(
  pullMG.pulled.some((r) => r.id === gShared),
  'manager M pulls the guests of the shared event',
);

const pushM = await pushPull(
  pgClient(M),
  'guests',
  [localGuest(gShared, evA, 'Shared guest (M)', T6)],
  { now: T6, writer: M },
);
const sharedAfter = await rows('select full_name from public.guests where id = $1', [gShared]);
ok(
  pushM.pushed === 1 && sharedAfter[0].full_name === 'Shared guest (M)',
  'manager M can push a guest update of the shared event',
);

try {
  await pushPull(
    pgClient(M),
    'events',
    [{ id: evA, name: 'M hack', last_write_at: ms(T6) }],
    { now: T6, writer: M },
  );
} catch {
  // El rechazo (RLS) es el resultado esperado; se valida por el efecto abajo.
}
const evAfter = await rows('select name from public.events where id = $1', [evA]);
ok(evAfter[0].name !== 'M hack', 'manager M cannot change the root event via sync');

await rejects(
  () =>
    pushPull(
      pgClient(M),
      'guests',
      [localGuest(randomUUID(), evB, 'M evil', T6)],
      { now: T6, writer: M },
    ),
  "manager M cannot push into another tenant's event",
);

// ---- Unauthenticated clients cannot sync ----------------------------------
let anonBlocked = false;
try {
  const anonRows = await as('anon', null, () => rows('select * from public.guests'));
  anonBlocked = anonRows.length === 0;
} catch {
  anonBlocked = true; // sin grant: permiso denegado, también es bloqueo
}
ok(anonBlocked, 'anon cannot read guests (no rows or permission denied)');
await rejects(
  () =>
    pushPull(
      pgClient(null, 'anon'),
      'guests',
      [localGuest(randomUUID(), evA, 'Anon', T1)],
      { now: T1 },
    ),
  'anon cannot push guests',
);

await db.close();

console.log(`\nTwo-user sync integration: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
