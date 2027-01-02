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
const {
  splitRemoteRows, TABLE_COLUMNS, SYNC_TABLES,
  DATE_COLUMNS, NUMBER_COLUMNS, BOOLEAN_COLUMNS, JSON_COLUMNS,
  LOCAL_OPTIONAL_COLUMNS, PUSH_OMITS_WHEN_NULL, PULL_TOLERATES_NULL,
} = require('../../.test-build/src/sync/mapping.js');
const { classifySyncError } = require('../../.test-build/src/sync/syncErrors.js');
const {
  pushRowsBatched,
  softDeleteRowsBatched,
  PUSH_BATCH_SIZE,
  DELETE_BATCH_SIZE,
} = require('../../.test-build/src/sync/pushBatch.js');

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

// HITO 20: membresías por evento.
await db.exec(readSql('supabase/migrations/0010_event_members.sql'));

// HITO 22: LWW aplicado en la base.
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
// Resto del esquema: un test de sync tiene que correr contra el esquema real,
// no contra una foto vieja (lo vigila __tests__/migrationReplay.test.ts).
await db.exec(readSql('supabase/migrations/0018_budget_tax_rate_fraction.sql'));
await db.exec(readSql('supabase/migrations/0019_atomic_rate_limit.sql'));
await db.exec(readSql('supabase/migrations/0020_public_invitation_read.sql'));
await db.exec(readSql('supabase/migrations/0021_schedule_rate_limit_prune.sql'));
await db.exec(readSql('supabase/migrations/0022_audit_invite_rotation.sql'));
await db.exec(readSql('supabase/migrations/0023_prune_job_observability.sql'));
await db.exec(readSql('supabase/migrations/0024_webhook_delivery_dedupe.sql'));
await db.exec(readSql('supabase/migrations/0025_payments_ledger.sql'));
// HITO 73: lectura de pagos por el dueño (vista + RLS).
await db.exec(readSql('supabase/migrations/0026_payments_owner_read.sql'));
// HITO 83: cursor del barrido de conciliación (sólo service_role).
await db.exec(readSql('supabase/migrations/0027_payment_reconcile_cursor.sql'));
await db.exec(readSql('supabase/migrations/0028_event_soft_delete_cascade.sql'));
// HITO 88: la papelera restaura el evento y los hijos que borró la cascada.
await db.exec(readSql('supabase/migrations/0029_event_restore_cascade.sql'));
// HITO 90: restaurar una fila hija borrada por error.
await db.exec(readSql('supabase/migrations/0030_child_restore.sql'));
// HITO 100: `timeline_nodes` recupera su `created_at` (el push lo enviaba y
// Postgres lo rechazaba con 42703).
await db.exec(readSql('supabase/migrations/0031_timeline_created_at.sql'));
// HITO 102: las fechas obligatorias (created_at / updated_at del cursor) dejan
// de admitir NULL.
await db.exec(readSql('supabase/migrations/0032_required_timestamps_not_null.sql'));
// HITO 105: el ancla de tenencia (event_id), duration_min, sort_order y
// guests.last_write_at dejan de admitir NULL: el pull los exige localmente.
await db.exec(readSql('supabase/migrations/0033_child_tenant_anchor_not_null.sql'));
await db.exec(readSql('supabase/migrations/0034_lww_clock_sanity.sql'));
// HITO 114: la cota del reloj LWW conserva el paso "+1 ms" de la cascada.
await db.exec(readSql('supabase/migrations/0035_lww_cap_keeps_cascade_step.sql'));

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
//
// `maxRows` emula el tope por request de PostgREST (`db-max-rows`, 1000 por
// defecto en Supabase): la consulta pide una ventana pero el servidor devuelve
// como mucho ese número de filas. El pull debe paginar para no perder filas.
function pgClient(userId, role = 'authenticated', options = {}) {
  const maxRows = Number.isFinite(options.maxRows) ? options.maxRows : 1000;
  return {
    from(table) {
      if (!/^[a-z_]+$/.test(table)) throw new Error(`unsafe table ${table}`);
      return {
        async select(_columns, page) {
          // HITO 108: la página se identifica por cursor keyset (`after`), no
          // por offset. `maxRows` sigue emulando el tope por request de
          // PostgREST, así que una página pedida puede volver corta.
          const limit = Math.max(0, Math.min(page?.limit ?? maxRows, maxRows));
          const sinceMs = page?.sinceMs ?? 0;
          const after = page?.after ?? null;
          const conditions = [];
          const params = [];
          if (sinceMs > 0) {
            params.push(new Date(sinceMs).toISOString());
            conditions.push(`updated_at >= $${params.length}`);
          }
          if (after) {
            params.push(after.updatedAt);
            const at = `$${params.length}`;
            params.push(after.id);
            const id = `$${params.length}`;
            conditions.push(`(updated_at > ${at} or (updated_at = ${at} and id > ${id}))`);
          }
          const where = conditions.length > 0 ? `where ${conditions.join(' and ')}` : '';
          try {
            const data = await as(role, userId, () =>
              rows(
                // PostgREST entrega `timestamptz` como string ISO; el driver de
                // PGlite lo entrega como `Date` (milisegundos) y el cursor keyset
                // necesita los microsegundos, así que el arnés lo proyecta a
                // texto para emular el contrato real (HITO 108).
                `select t.*, t.updated_at::text as __updated_at_text
                   from public.${table} t ${where}
                  order by t.updated_at asc, t.id asc
                  limit ${limit}`,
                params,
              ),
            );
            return {
              data: data.map(({ __updated_at_text, ...rest }) => ({
                ...rest,
                updated_at: __updated_at_text,
              })),
              error: null,
            };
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

// Envuelve un cliente para contar cuántos requests de lectura hace el pull.
function countingClient(inner) {
  const stats = { selectCalls: 0 };
  return {
    stats,
    client: {
      from(table) {
        const base = inner.from(table);
        return {
          select(columns, page) {
            stats.selectCalls += 1;
            return base.select(columns, page);
          },
          upsert(input) {
            return base.upsert(input);
          },
        };
      },
    },
  };
}

// HITO 24: cliente de push por lote sobre PGlite. Cada `upsert` es un request;
// las filas se aplican bajo el rol/claims del usuario para que RLS aplique.
function pushBatchClient(userId, role = 'authenticated') {
  const stats = { upsertCalls: 0, rows: 0 };
  return {
    stats,
    client: {
      async upsert(table, batch) {
        stats.upsertCalls += 1;
        stats.rows += batch.length;
        try {
          for (const row of batch) {
            await as(role, userId, () => upsertRow(table, row));
          }
          return { error: null };
        } catch (error) {
          return { error: pgError(error) };
        }
      },
    },
  };
}

// HITO 25: cliente de soft delete por lote sobre PGlite. Emula
// `.update(patch).in('id', ids)` de PostgREST bajo el rol/claims del usuario.
function softDeleteBatchClient(userId, role = 'authenticated') {
  const stats = { softDeleteCalls: 0, ids: 0 };
  return {
    stats,
    client: {
      async softDelete(table, batchIds, patch) {
        stats.softDeleteCalls += 1;
        stats.ids += batchIds.length;
        const placeholders = batchIds.map((_, i) => `$${i + 4}`).join(', ');
        try {
          await as(role, userId, () =>
            db.query(
              `update public.${table}
               set is_deleted = $1, updated_at = $2, last_write_at = $3
               where id in (${placeholders})`,
              [patch.is_deleted, patch.updated_at, patch.last_write_at, ...batchIds],
            ),
          );
          return { error: null };
        } catch (error) {
          return { error: pgError(error) };
        }
      },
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

// HITO 73: un pago por inquilino en el libro privado. La app los lee por la
// vista `public.payments` (security_invoker + RLS).
await db.query(
  `insert into private.payments
     (mp_payment_id, event_id, status, amount, currency, mp_last_updated, received_at, updated_at)
   values ('900000000001', $1, 'approved', 100, 'ARS', $3, $3, $3),
          ('900000000002', $2, 'pending', 200, 'ARS', $3, $3, $3)`,
  [evA, evB, T0],
);

// ---- Pull isolation --------------------------------------------------------
const pullA = await pushPull(pgClient(A), 'guests', [], {});
ok(ids(pullA.pulled).join() === gA, 'A pulls only its own guest');
ok(pullA.remote === 1, 'A remote read is scoped to 1 row by RLS');

const pullB = await pushPull(pgClient(B), 'guests', [], {});
ok(ids(pullB.pulled).join() === gB, 'B pulls only its own guest');

const eventsA = await pushPull(pgClient(A), 'events', [], {});
ok(ids(eventsA.pulled).join() === evA, 'A pulls only its own events');

// HITO 73: el pull de pagos también queda acotado por RLS (vista 0026).
const payA = await pushPull(pgClient(A), 'payments', [], {});
ok(ids(payA.pulled).join() === '900000000001', 'A pulls only its own payment');
const payB = await pushPull(pgClient(B), 'payments', [], {});
ok(ids(payB.pulled).join() === '900000000002', 'B pulls only its own payment');

// La app nunca empuja pagos; si lo intentara, no tiene privilegio (42501).
const pushPaymentError = await (async () => {
  try {
    await pushPull(
      pgClient(A),
      'payments',
      [{ id: '900000000009', event_id: evA, status: 'approved', amount: 1, mp_last_updated: ms(T0), received_at: ms(T0), updated_at: ms(T0), last_write_at: ms(T0) }],
      { now: T0, writer: A },
    );
    return null;
  } catch (error) {
    return error?.code ?? error?.message ?? 'unknown';
  }
})();
ok(pushPaymentError === '42501', `HITO 73: a client cannot push payments (got ${pushPaymentError})`);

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

// ---- HITO 23: pull paginado (tope de filas por request) -------------------
// PostgREST devuelve como máximo `db-max-rows` filas por request (1000 en
// Supabase). Sin paginar, la lectura llega truncada y el cursor avanza por
// encima de lo no recibido: las filas que faltan no se piden nunca más.
const BULK = 1001;
await db.query(
  `insert into public.guests (id, event_id, full_name, last_write_at)
   select gen_random_uuid(), $1, 'Bulk ' || i, now()
   from generate_series(1, $2) i`,
  [evA, BULK],
);

const totalA = (
  await as('authenticated', A, () => rows('select count(*)::int as n from public.guests'))
)[0].n;
ok(totalA > 1000, `fixture: A reads ${totalA} guests (> PostgREST default cap)`);

// Control negativo: una lectura de una sola página se corta en el tope.
const legacyRead = await as('authenticated', A, () =>
  rows('select id from public.guests order by updated_at asc, id asc limit 1000'),
);
ok(
  legacyRead.length === 1000 && legacyRead.length < totalA,
  'negative control: a single unpaginated read stops at the 1000-row cap',
);

const counted = countingClient(pgClient(A));
const bulkPull = await pushPull(counted.client, 'guests', [], {});
ok(bulkPull.remote === totalA, `paged pull reads all ${totalA} rows, not just the first page`);
ok(bulkPull.pulled.length === totalA, 'paged pull hands every row to the local mirror');
ok(new Set(bulkPull.pulled.map((r) => r.id)).size === totalA, 'no row duplicated across pages');
ok(counted.stats.selectCalls >= 3, `pull used ${counted.stats.selectCalls} page requests`);

// El tope del servidor puede ser menor que el tamaño de página pedido: el
// paginador avanza por las filas realmente recibidas, no por el tamaño pedido.
const capped = countingClient(pgClient(A, 'authenticated', { maxRows: 200 }));
const cappedPull = await pushPull(capped.client, 'guests', [], {});
ok(cappedPull.remote === totalA, 'paged pull survives a server cap below the page size');
ok(
  cappedPull.pulled.length === totalA,
  'rows are complete even when the server returns short pages',
);

// Pull incremental con cursor: sigue drenando todas las páginas.
const incremental = await pushPull(pgClient(A), 'guests', [], { since: Date.now() - 60_000 });
ok(
  incremental.remote === totalA && incremental.pulled.length === totalA,
  'incremental pull with a cursor still drains every page',
);

// ---- HITO 24: push por lote (un upsert por lote, no por fila) --------------
const BATCH_TOTAL = PUSH_BATCH_SIZE * 2 + 37;
const batchRows = Array.from({ length: BATCH_TOTAL }, (_, i) =>
  localGuest(randomUUID(), evA, `Batch ${i}`, T2),
);
const pushStats = pushBatchClient(A);
const batchResult = await pushRowsBatched(pushStats.client, 'guests', batchRows, {
  now: T2,
  writer: A,
});
ok(batchResult.pushed === BATCH_TOTAL, `batch push uploads all ${BATCH_TOTAL} rows`);
ok(
  batchResult.requests === Math.ceil(BATCH_TOTAL / PUSH_BATCH_SIZE),
  `batch push uses ${batchResult.requests} requests instead of ${BATCH_TOTAL}`,
);
ok(pushStats.stats.upsertCalls === batchResult.requests, 'exactly one upsert request per batch');
const batchStored = await rows(
  `select count(*)::int as n from public.guests where full_name like 'Batch %'`,
);
ok(batchStored[0].n === BATCH_TOTAL, 'every batched row reached the server');

// Un lote dirigido a otro tenant lo rechaza RLS y no persiste ninguna fila.
// HITO 86: un rechazo permanente ya no se relanza; se aísla por fila y se
// reporta en `rejected` (antes esta aserción esperaba una excepción).
const evilIds = [randomUUID(), randomUUID(), randomUUID()];
const evilBatch = evilIds.map((id, i) => localGuest(id, evB, `Evil ${i}`, T2));
const evilRejected = [];
const evilResult = await pushRowsBatched(pushBatchClient(A).client, 'guests', evilBatch, {
  now: T2,
  writer: A,
  onRejected: (table, row, error) => {
    evilRejected.push({ table, id: row.id, code: error?.code });
  },
});
ok(
  evilResult.pushed === 0 && evilResult.rejected === evilIds.length,
  `a batch aimed at another tenant is rejected by RLS (pushed=${evilResult.pushed}, rejected=${evilResult.rejected})`,
);
ok(
  evilRejected.length === evilIds.length && evilRejected.every((r) => r.code === '42501'),
  'the RLS rejection is reported per row with code 42501',
);
const evilStored = await rows(
  'select id from public.guests where id in ($1, $2, $3)',
  evilIds,
);
ok(evilStored.length === 0, 'no row from the rejected batch was stored');

// ---- HITO 103: un valor inválido no puede bloquear la tabla entera ---------
// Un lote es atómico: si el error es reintentable, `isolateFailures` lo relanza,
// nada avanza y WatermelonDB reintenta para siempre. Un valor que el servidor
// rechaza (NOT NULL, overflow) nunca se arregla reintentando: hay que aislar la
// fila veneno y dejar pasar el resto del lote.
const goodIds = [randomUUID(), randomUUID()];
const poisonId = randomUUID();
const mixedBatch = [
  localGuest(goodIds[0], evA, 'Mixed good 1', T2),
  // `full_name` es NOT NULL en Postgres (23502) y el push lo manda en null.
  localGuest(poisonId, evA, 'Mixed poison', T2, { full_name: null }),
  localGuest(goodIds[1], evA, 'Mixed good 2', T2),
];
const mixedRejected = [];
const mixedResult = await pushRowsBatched(pushBatchClient(A).client, 'guests', mixedBatch, {
  now: T2,
  writer: A,
  onRejected: (table, row, error) => {
    mixedRejected.push({ table, id: row.id, code: error?.code });
  },
});
ok(
  mixedResult.pushed === goodIds.length && mixedResult.rejected === 1,
  `a NOT NULL value is quarantined without blocking its batch (pushed=${mixedResult.pushed}, rejected=${mixedResult.rejected})`,
);
ok(
  mixedRejected.length === 1 &&
    mixedRejected[0].id === poisonId &&
    mixedRejected[0].code === '23502' &&
    classifySyncError({ code: mixedRejected[0].code }).retriable === false,
  'the offending row is reported with code 23502 as permanent',
);
const mixedStored = await rows(
  'select id::text as id from public.guests where id in ($1, $2) order by id::text',
  goodIds,
);
ok(
  mixedStored.length === goodIds.length,
  'the healthy rows of the same batch still reach the server',
);

// Mismo defecto por el otro camino: un monto que no entra en numeric(12,2)
// (22003) tampoco se arregla reintentando.
const goodBudgetId = randomUUID();
const poisonBudgetId = randomUUID();
const budgetRow = (id, amount) => ({
  id,
  event_id: evA,
  concept: `Poison budget ${id.slice(0, 8)}`,
  amount,
  tax_rate: 0.21,
  is_deleted: false,
  last_write_at: ms(T2),
  created_at: ms(T2),
  updated_at: ms(T2),
});
const budgetRejected = [];
const budgetResult = await pushRowsBatched(
  pushBatchClient(A).client,
  'budget_items',
  [budgetRow(goodBudgetId, 1500.5), budgetRow(poisonBudgetId, 1e12)],
  {
    now: T2,
    writer: A,
    onRejected: (table, row, error) => {
      budgetRejected.push({ table, id: row.id, code: error?.code });
    },
  },
);
ok(
  budgetResult.pushed === 1 && budgetResult.rejected === 1 && budgetRejected[0]?.code === '22003',
  `an out-of-range amount is quarantined as 22003 (pushed=${budgetResult.pushed}, rejected=${budgetResult.rejected}, code=${budgetRejected[0]?.code})`,
);

// ---- HITO 104: un `invite_slug` nulo no se empuja como NULL ----------------
// El esquema local declara `invite_slug` opcional: WatermelonDB entrega la
// columna como `invite_slug: null` (clave presente), no ausente. El push la
// mandaba como NULL explícito y chocaba con el NOT NULL del servidor (23502)
// aunque 0009 le puso un DEFAULT que sabe generarla. Un invitado legado sin
// slug quedaba en cuarentena para siempre; debe sincronizarse y recibir el
// slug del servidor.
const sluglessId = randomUUID();
const slugless = localGuest(sluglessId, evA, 'Sin slug', T2, { invite_slug: null });
let sluglessError = null;
try {
  await pushPull(pgClient(A), 'guests', [slugless], { now: T2, writer: A });
} catch (error) {
  sluglessError = error;
}
ok(
  sluglessError === null,
  `a guest with a null invite_slug still pushes (error=${sluglessError?.code ?? 'none'})`,
);
const slugRow = await rows('select invite_slug from public.guests where id = $1', [sluglessId]);
ok(
  slugRow.length === 1 &&
    typeof slugRow[0].invite_slug === 'string' &&
    slugRow[0].invite_slug.length > 0,
  `the server generated an invite_slug for the guest (got=${slugRow[0]?.invite_slug ?? 'none'})`,
);
const slugPull = await pushPull(pgClient(A), 'guests', [], { since: 0 });
const pulledSlug = slugPull.pulled.find((r) => r.id === sluglessId)?.invite_slug;
ok(
  typeof pulledSlug === 'string' && pulledSlug.length > 0,
  'the generated invite_slug comes back on pull',
);

// Eventos sin owner_id dentro de un lote toman auth.uid().
const autoIds = [randomUUID(), randomUUID()];
const autoEvents = autoIds.map((id, i) => ({
  id,
  name: `Auto batch ${i}`,
  event_date: ms(T2),
  mode: 'zen',
  guest_count: 0,
  is_deleted: false,
  last_write_at: ms(T2),
  created_at: ms(T2),
  updated_at: ms(T2),
}));
await pushRowsBatched(pushBatchClient(A).client, 'events', autoEvents, {
  now: T2,
  writer: A,
  userId: A,
});
const autoOwners = await rows(
  'select owner_id from public.events where id in ($1, $2) order by id',
  autoIds,
);
ok(
  autoOwners.length === 2 && autoOwners.every((r) => r.owner_id === A),
  'batched events without owner_id default to auth.uid()',
);

// ---- HITO 25: soft delete por lote (un UPDATE ... IN por lote) ------------
const DEL_TOTAL = DELETE_BATCH_SIZE * 2 + 7;
const delIds = Array.from({ length: DEL_TOTAL }, () => randomUUID());
await pushRowsBatched(
  pushBatchClient(A).client,
  'guests',
  delIds.map((id, i) => localGuest(id, evA, `Delete ${i}`, T3)),
  { now: T3, writer: A },
);

const delStats = softDeleteBatchClient(A);
const delResult = await softDeleteRowsBatched(delStats.client, 'guests', delIds, { now: T4 });
ok(delResult.deleted === DEL_TOTAL, `batched soft delete covers all ${DEL_TOTAL} ids`);
ok(
  delResult.requests === Math.ceil(DEL_TOTAL / DELETE_BATCH_SIZE),
  `soft delete uses ${delResult.requests} requests instead of ${DEL_TOTAL}`,
);
ok(delStats.stats.softDeleteCalls === delResult.requests, 'exactly one soft-delete request per batch');
const delStored = await rows(
  `select count(*)::int as n from public.guests where full_name like 'Delete %' and is_deleted = true`,
);
ok(delStored[0].n === DEL_TOTAL, 'every batched id is stored as a tombstone');
const delStamps = await rows(
  `select distinct last_write_at from public.guests where full_name like 'Delete %'`,
);
ok(
  delStamps.length === 1 && new Date(delStamps[0].last_write_at).getTime() === ms(T4),
  'soft delete seals last_write_at with the push clock',
);

// Un lote dirigido a otro tenant no modifica la fila: RLS filtra el UPDATE y
// PostgREST responde 0 filas SIN error, así que el cliente no puede distinguirlo.
const foreignId = randomUUID();
await pushRowsBatched(
  pushBatchClient(B).client,
  'guests',
  [localGuest(foreignId, evB, 'Foreign B', T3)],
  { now: T3, writer: B },
);
const crossStats = softDeleteBatchClient(A);
const crossResult = await softDeleteRowsBatched(crossStats.client, 'guests', [foreignId], {
  now: T4,
});
const foreignRow = await rows('select is_deleted from public.guests where id = $1', [foreignId]);
ok(
  foreignRow.length === 1 && foreignRow[0].is_deleted === false,
  "A's batched soft delete does not touch another tenant's row",
);
ok(crossResult.requests === 1, 'the cross-tenant request is still attempted');

// Ids repetidos colapsan en un solo request.
const dedupeId = randomUUID();
await pushRowsBatched(
  pushBatchClient(A).client,
  'guests',
  [localGuest(dedupeId, evA, 'Dedupe', T3)],
  { now: T3, writer: A },
);
const dedupeStats = softDeleteBatchClient(A);
const dedupeResult = await softDeleteRowsBatched(
  dedupeStats.client,
  'guests',
  [dedupeId, dedupeId, dedupeId],
  { now: T4 },
);
ok(
  dedupeResult.deleted === 1 && dedupeResult.requests === 1,
  'duplicate ids collapse into one soft delete',
);
ok(dedupeStats.stats.ids === 1, 'only one id reaches the server');

// Sin ids no hay request.
const emptyStats = softDeleteBatchClient(A);
const emptyResult = await softDeleteRowsBatched(emptyStats.client, 'guests', [], { now: T4 });
ok(
  emptyResult.requests === 0 && emptyStats.stats.softDeleteCalls === 0,
  'no ids means no soft-delete request',
);

// ---- HITO 88: restaurar un evento devuelve sus datos al pull --------------
// Recorrido de dos dispositivos del MISMO dueño: el primero borra el evento
// (el servidor cascadea), el segundo ve los tombstones como `deleted` en el
// pull, el dueño restaura con la RPC que usa la app y el pull vuelve a ofrecer
// el evento y sus hijos como filas vivas.
const restoreEventId = randomUUID();
const restoreGuestId = randomUUID();
const restoreProviderId = randomUUID();

function localEvent(id, name, iso, overrides = {}) {
  return {
    id,
    owner_id: A,
    name,
    event_date: ms(iso),
    is_deleted: false,
    last_write_at: ms(iso),
    created_at: ms(iso),
    updated_at: ms(iso),
    ...overrides,
  };
}

await pushPull(pgClient(A), 'events', [localEvent(restoreEventId, 'Papelera A', T1)], {
  now: T1,
  writer: A,
});
await pushPull(
  pgClient(A),
  'guests',
  [localGuest(restoreGuestId, restoreEventId, 'Guest restore', T1)],
  { now: T1, writer: A },
);
await db.query(
  `insert into public.providers (id, event_id, category, name, qr_token, last_write_at, updated_at)
   values ($1, $2, 'catering', 'Provider restore', 'qr-restore', $3, $3)`,
  [restoreProviderId, restoreEventId, T1],
);

// Dispositivo 1: borra el evento. Push = upsert del tombstone (is_deleted=true).
const deleteEventPush = await pushPull(
  pgClient(A),
  'events',
  [localEvent(restoreEventId, 'Papelera A', T2, { is_deleted: true })],
  { now: T2, writer: A },
);
ok(deleteEventPush.pushed === 1, 'HITO 88: the owner pushes the event tombstone');
const cascadedGuest = (
  await rows('select is_deleted, last_writer from public.guests where id = $1', [restoreGuestId])
)[0];
ok(
  cascadedGuest?.is_deleted === true && cascadedGuest.last_writer === 'owner:event-delete',
  'HITO 88: the push of the event tombstone cascades on the server',
);

// Dispositivo 2 (mismo dueño): el pull lo ve como `deleted`, no como fila viva.
const rawTrash = (await as('authenticated', A, () => rows('select * from public.events'))).filter(
  (r) => r.id === restoreEventId,
);
const trashSplit = splitRemoteRows('events', rawTrash, new Set());
ok(
  trashSplit.deleted.includes(restoreEventId) &&
    ![...trashSplit.created, ...trashSplit.updated].some((r) => r.id === restoreEventId),
  'HITO 88: the other device pulls the event as a tombstone',
);

// El dueño restaura con la RPC de la papelera (PostgREST `rpc`).
const restored = await as('authenticated', A, () =>
  rows('select public.restore_event($1) as n', [restoreEventId]),
);
ok(Number(restored[0]?.n) === 1, 'HITO 88: the trash RPC restores one event');

// Dispositivo 2: el mismo pull ahora ofrece el evento y el hijo restaurados.
const rawAlive = (await as('authenticated', A, () => rows('select * from public.events'))).filter(
  (r) => r.id === restoreEventId,
);
const aliveSplit = splitRemoteRows('events', rawAlive, new Set());
ok(
  aliveSplit.created.some((r) => r.id === restoreEventId) &&
    !aliveSplit.deleted.includes(restoreEventId),
  'HITO 88: after restoring, the event comes back as a live row in the pull',
);
const rawGuests = (
  await as('authenticated', A, () => rows('select * from public.guests'))
).filter((r) => r.id === restoreGuestId);
const guestSplit = splitRemoteRows('guests', rawGuests, new Set());
ok(
  guestSplit.created.some((r) => r.id === restoreGuestId),
  'HITO 88: the restored child is pulled as a live row again',
);
const restoredProvider = (
  await rows('select is_deleted, last_writer from public.providers where id = $1', [restoreProviderId])
)[0];
ok(
  restoredProvider?.is_deleted === false && restoredProvider.last_writer === 'owner:event-restore',
  'HITO 88: the provider restored with the cascade attribution',
);

// El otro inquilino no ve ni el tombstone ni la restauración.
const bSeesRestore = await as('authenticated', B, () =>
  rows('select id from public.events where id = $1', [restoreEventId]),
);
ok(bSeesRestore.length === 0, "HITO 88: B never sees A's restored event");

// ---- HITO 90: restaurar un hijo borrado por fila --------------------------
// El borrado por fila destruye la copia local del dispositivo que borra; el
// otro dispositivo ve el tombstone. `restore_child` (INVOKER + RLS) revive la
// fila y el pull siguiente la devuelve como viva.
const childEvent = randomUUID();
const childGuest = randomUUID();
await as('authenticated', A, () =>
  rows(
    `insert into public.events (id, owner_id, name, event_date) values ($1, $2, 'Child sync', now())`,
    [childEvent, A],
  ),
);
await as('authenticated', A, () =>
  rows(
    `insert into public.guests (id, event_id, full_name, invite_slug) values ($1, $2, 'Guest sync', 'slug-sync-90')`,
    [childGuest, childEvent],
  ),
);
const childTomb = (
  await as('authenticated', A, () =>
    rows(
      `update public.guests
          set is_deleted = true, last_write_at = clock_timestamp(), last_writer = $1
        where id = $2
        returning last_write_at`,
      [A, childGuest],
    ),
  )
)[0];
ok(childTomb !== undefined, 'HITO 90: the owner deletes the child by hand');

const rawChildTrash = (
  await as('authenticated', A, () => rows('select * from public.guests'))
).filter((r) => r.id === childGuest);
const childTrashSplit = splitRemoteRows('guests', rawChildTrash, new Set());
ok(
  childTrashSplit.deleted.includes(childGuest) &&
    ![...childTrashSplit.created, ...childTrashSplit.updated].some((r) => r.id === childGuest),
  'HITO 90: the other device pulls the child as a tombstone',
);

const childRestored = await as('authenticated', A, () =>
  rows(`select public.restore_child($1, 'guests', $2) as n`, [childEvent, childGuest]),
);
ok(Number(childRestored[0]?.n) === 1, 'HITO 90: restore_child revives the row');
ok(
  new Date(
    (await rows('select last_write_at from public.guests where id = $1', [childGuest]))[0].last_write_at,
  ).getTime() > new Date(childTomb.last_write_at).getTime(),
  'HITO 90: the server clock beats the tombstone, so a stale pull cannot re-delete it',
);

const rawChildAlive = (
  await as('authenticated', A, () => rows('select * from public.guests'))
).filter((r) => r.id === childGuest);
const childAliveSplit = splitRemoteRows('guests', rawChildAlive, new Set());
ok(
  childAliveSplit.created.some((r) => r.id === childGuest) && !childAliveSplit.deleted.includes(childGuest),
  'HITO 90: after restoring, the child comes back as a live row in the pull',
);

const bChildRestore = await as('authenticated', B, () =>
  rows(`select public.restore_child($1, 'guests', $2) as n`, [childEvent, childGuest]),
);
ok(Number(bChildRestore[0]?.n) === 0, 'HITO 90: another tenant restores 0 rows');
const bSeesChild = await as('authenticated', B, () =>
  rows('select id from public.guests where id = $1', [childGuest]),
);
ok(bSeesChild.length === 0, "HITO 90: B never sees A's restored child");

// ---- HITO 100/101: el espejo local y el esquema remoto coinciden -----------
//
// `localToRemote` arma el upsert recorriendo `TABLE_COLUMNS`. Una columna del
// espejo que no exista en Postgres hace que TODO upsert de esa tabla sea
// rechazado por esquema (42703), la fila vaya a cuarentena y la tabla no salga
// nunca del dispositivo. Y una columna remota que falte en el espejo se pierde
// en silencio al traerla. Esto se vigila columna por columna, en las dos
// direcciones, contra el esquema real y no contra una foto del `schema.sql`.
//
// HITO 101: además del NOMBRE se vigila el TIPO. Un `timestamptz` que se
// degrade a `timestamp` (sin zona) o a `text` no rompe el upsert, así que el
// 42703 de HITO 100 no lo detecta: rompe el orden del cursor de pull
// (`updated_at > lastPulledAt`) y el LWW de `0011`, que comparan los valores
// como instantes. La categoría esperada de cada columna sale de las mismas
// constantes con las que `localToRemote` decide cómo serializarla, no de una
// lista paralela que pueda desincronizarse.
const REMOTE_TYPES_BY_KIND = {
  // epoch ms local <-> instante remoto. `timestamp with time zone` es lo único
  // que preserva el instante sin ambigüedad de zona horaria.
  date: new Set(['timestamp with time zone']),
  number: new Set(['numeric', 'integer', 'bigint', 'smallint', 'double precision', 'real', 'decimal']),
  boolean: new Set(['boolean']),
  json: new Set(['jsonb', 'json']),
  // Texto y uuid se guardan como string local; `coerce` no los toca.
  string: new Set(['text', 'character varying', 'uuid']),
};
const remoteKindOf = (column) => {
  if (DATE_COLUMNS.has(column)) return 'date';
  if (NUMBER_COLUMNS.has(column)) return 'number';
  if (BOOLEAN_COLUMNS.has(column)) return 'boolean';
  if (JSON_COLUMNS.has(column)) return 'json';
  return 'string';
};

// HITO 102: `data_type = 'numeric'` no dice cuántos dígitos ni decimales guarda
// la columna. Un `tax_rate` con escala < 4 redondea 0.105 → 0.11 (exactamente el
// defecto que 0018 corrigió: 10,5% cobrado como 11%); un `amount` con escala < 2
// pierde centavos en silencio. El dinero no tolera el redondeo que un `data_type`
// genérico deja pasar, así que se vigila precisión/escala con un mínimo.
// `payments.amount` es una vista sobre el libro mayor: information_schema
// también reporta su precisión, así que entra en la misma guarda.
const MONEY_MINIMUM = {
  amount: { precision: 12, scale: 2 },
  tax_rate: { precision: 5, scale: 4 },
};

// Columnas que el pull exige NO nulas: la identidad y las fechas obligatorias de
// todo modelo local. `last_write_at` queda fuera (0011: NULL = epoch, a
// propósito) y `audit_logs.created_at` también (pull-only; mapping.ts compensa).
// `payments` no se afirma: su nulabilidad es del libro mayor, no del espejo.
const REQUIRED_NOT_NULL = {
  events: ['id', 'created_at', 'updated_at', 'is_deleted'],
  guests: ['id', 'created_at', 'updated_at', 'is_deleted'],
  providers: ['id', 'created_at', 'updated_at', 'is_deleted'],
  budget_items: ['id', 'created_at', 'updated_at', 'is_deleted'],
  timeline_nodes: ['id', 'created_at', 'updated_at', 'is_deleted'],
  audit_logs: ['id', 'updated_at'],
};

for (const table of SYNC_TABLES) {
  const remote = await rows(
    `select column_name, data_type, numeric_precision, numeric_scale, is_nullable, column_default
       from information_schema.columns
      where table_schema = 'public' and table_name = $1`,
    [table],
  );
  const remoteCols = remote.map((r) => r.column_name);
  const remoteType = new Map(remote.map((r) => [r.column_name, r.data_type]));
  const remoteMeta = new Map(remote.map((r) => [r.column_name, r]));
  const mirror = TABLE_COLUMNS[table];
  const missingInDb = mirror.filter((c) => !remoteCols.includes(c));
  const missingInMirror = remoteCols.filter((c) => !mirror.includes(c));
  ok(
    missingInDb.length === 0,
    `${table}: every mirrored column exists remotely (missing: ${missingInDb.join(',') || 'none'})`,
  );
  ok(
    missingInMirror.length === 0,
    `${table}: every remote column is mirrored locally (missing: ${missingInMirror.join(',') || 'none'})`,
  );
  // Sólo se comparan tipos de columnas que existen a ambos lados; una columna
  // ausente ya la reporta la guarda de nombres de arriba.
  const typeMismatches = mirror
    .filter((c) => remoteType.has(c))
    .map((c) => {
      const kind = remoteKindOf(c);
      const actual = remoteType.get(c);
      return REMOTE_TYPES_BY_KIND[kind].has(actual) ? null : `${c}=${actual} (want ${kind})`;
    })
    .filter(Boolean);
  ok(
    typeMismatches.length === 0,
    `${table}: every mirrored column has the expected remote type (${typeMismatches.join(', ') || 'ok'})`,
  );
  // HITO 102: el dinero conserva suficientes dígitos y decimales.
  const precisionMismatches = Object.entries(MONEY_MINIMUM)
    .filter(([c]) => mirror.includes(c) && remoteMeta.has(c))
    .map(([c, min]) => {
      const meta = remoteMeta.get(c);
      const precision = Number(meta.numeric_precision);
      const scale = Number(meta.numeric_scale);
      const enough =
        Number.isInteger(precision) &&
        Number.isInteger(scale) &&
        precision >= min.precision &&
        scale >= min.scale;
      return enough
        ? null
        : `${c}=numeric(${meta.numeric_precision ?? '?'},${meta.numeric_scale ?? '?'}) (want >= numeric(${min.precision},${min.scale}))`;
    })
    .filter(Boolean);
  ok(
    precisionMismatches.length === 0,
    `${table}: money columns keep enough precision/scale (${precisionMismatches.join(', ') || 'ok'})`,
  );
  // HITO 102: las fechas obligatorias no admiten NULL.
  const nullableRequired = (REQUIRED_NOT_NULL[table] ?? []).filter((c) => {
    const meta = remoteMeta.get(c);
    return meta ? meta.is_nullable !== 'NO' : false;
  });
  ok(
    nullableRequired.length === 0,
    `${table}: required columns are NOT NULL (nullable: ${nullableRequired.join(',') || 'none'})`,
  );
  // HITO 104: nulabilidad en la dirección inversa. Una columna opcional local
  // (WatermelonDB la entrega como null con la clave presente) que el servidor
  // exige NOT NULL haría 23502 en cada push de una fila sin valor. Se permite
  // sólo si el push la omite cuando es null y el servidor tiene un DEFAULT que
  // la genera; si no, es un hazard real que hay que cerrar.
  const pushHazards = (LOCAL_OPTIONAL_COLUMNS[table] ?? [])
    .filter((c) => remoteMeta.has(c) && remoteMeta.get(c).is_nullable !== 'YES')
    .map((c) => {
      const omits = PUSH_OMITS_WHEN_NULL.has(c);
      const hasDefault = remoteMeta.get(c)?.column_default != null;
      return omits && hasDefault
        ? null
        : `${c} (remote NOT NULL; omit=${omits}, default=${hasDefault})`;
    })
    .filter(Boolean);
  ok(
    pushHazards.length === 0,
    `${table}: locally-optional columns are nullable or server-generated (hazards: ${pushHazards.join(', ') || 'none'})`,
  );
  // HITO 105: nulabilidad en la dirección PULL. Una columna que el modelo local
  // exige (no está en LOCAL_OPTIONAL_COLUMNS) y que el servidor admite nula
  // llega al pull como `null`; WatermelonDB rechaza asignar `null` a una columna
  // requerida y la fila nunca aparece en el dispositivo, sin error visible. Sólo
  // se tolera si está declarada en PULL_TOLERATES_NULL, donde `remoteToLocal` la
  // compensa. `payments` es una vista: information_schema reporta todas sus
  // columnas como anulables y no refleja el libro mayor, así que no se afirma
  // (igual que en REQUIRED_NOT_NULL).
  if (table !== 'payments') {
    const locallyOptional = new Set(LOCAL_OPTIONAL_COLUMNS[table] ?? []);
    const tolerated = new Set(PULL_TOLERATES_NULL[table] ?? []);
    const pullHazards = mirror
      .filter((c) => remoteMeta.has(c) && remoteMeta.get(c).is_nullable === 'YES')
      .filter((c) => !locallyOptional.has(c) && !tolerated.has(c));
    ok(
      pullHazards.length === 0,
      `${table}: locally-required columns are NOT NULL or pull-compensated (hazards: ${pullHazards.join(',') || 'none'})`,
    );
    // La excepción tiene que seguir siendo real: si la columna ya es NOT NULL o
    // es opcional localmente, la entrada es basura que taparía un caso nuevo.
    const staleTolerated = [...tolerated].filter((c) => {
      const meta = remoteMeta.get(c);
      return !meta || meta.is_nullable !== 'YES' || locallyOptional.has(c);
    });
    ok(
      staleTolerated.length === 0,
      `${table}: declared pull-null exceptions are still real (stale: ${staleTolerated.join(',') || 'none'})`,
    );
  }
}

// ---- HITO 105: el ancla de tenencia es NOT NULL de verdad ----------------
// La guarda de arriba lee el catálogo; esto prueba que el motor lo hace cumplir
// sobre una fila real. Una fila hija sin `event_id` no pertenece a ningún
// propietario, así que ninguna política RLS puede leerla: se rechaza al nacer.
for (const [table, columns, values] of [
  ['guests', `full_name, rsvp_status`, `'Huérfano', 'pending'`],
  ['providers', `category, name, qr_token`, `'catering', 'Sin evento', 'qr-huerfano'`],
  ['budget_items', `concept, amount`, `'Sin evento', 10`],
  ['timeline_nodes', `title, starts_at, ends_at`, `'Sin evento', now(), now()`],
]) {
  const code = await db
    .query(`insert into public.${table} (${columns}) values (${values}) returning id`)
    .then(() => 'inserted')
    .catch((e) => e.code);
  ok(code === '23502', `${table}: a child row without event_id is rejected (code=${code})`);
}

// ---- HITO 100: el cronograma viaja ----------------------------------------
// `timeline_nodes` era la única tabla espejada sin `created_at` remoto: el push
// mandaba la columna, Postgres la rechazaba y cada nodo del cronograma terminaba
// en cuarentena. Se prueba el camino real (`localToRemote` dentro de `pushPull`),
// no un payload a mano.
const nodeA = randomUUID();
const localNode = {
  id: nodeA,
  event_id: evA,
  provider_id: null,
  title: 'Montaje',
  starts_at: ms(T1),
  ends_at: ms(T2),
  sort_order: 1,
  is_deleted: false,
  last_write_at: ms(T1),
  last_writer: A,
  created_at: ms(T1),
  updated_at: ms(T1),
};
const pushNode = await (async () => {
  try {
    return await pushPull(pgClient(A), 'timeline_nodes', [localNode], { now: T1, writer: A });
  } catch (error) {
    return { error };
  }
})();
ok(
  !pushNode.error && pushNode.pushed === 1,
  `A pushes a timeline node into its own event (${
    pushNode.error?.code ?? pushNode.error?.message ?? `pushed ${pushNode.pushed}`
  })`,
);

const storedNode = await rows(
  'select event_id, created_at from public.timeline_nodes where id = $1',
  [nodeA],
);
ok(
  storedNode.length === 1 && storedNode[0].event_id === evA,
  'timeline node persisted under event A',
);
ok(
  storedNode[0] && new Date(storedNode[0].created_at).getTime() === ms(T1),
  'the server keeps the creation time instead of dropping it',
);

const pullNodeA = await pushPull(pgClient(A), 'timeline_nodes', [], {});
const pulledNode = pullNodeA.pulled.find((r) => r.id === nodeA);
ok(
  pulledNode && pulledNode.created_at === ms(T1),
  `the pull brings the timeline node back with its created_at (${pulledNode?.created_at})`,
);

const pullNodeB = await pushPull(pgClient(B), 'timeline_nodes', [], {});
ok(
  !pullNodeB.pulled.some((r) => r.id === nodeA),
  "B never pulls A's timeline node",
);

// ---- HITO 102: el dinero sobrevive el viaje sin redondeo ------------------
// Prueba de comportamiento, no de catálogo: empuja el mayor monto que
// numeric(12,2) admite y un IVA de 10,5% (el caso exacto que 0018 corrigió),
// por el camino real (`pushPull` → `localToRemote` → upsert), y exige que el
// servidor devuelva los mismos valores. Si la escala bajara, `0.105` volvería
// como `0.11` y el importe perdería centavos.
const budgetA = randomUUID();
const localBudget = {
  id: budgetA,
  event_id: evA,
  concept: 'Catering',
  amount: 9999999999.99,
  tax_rate: 0.105,
  is_deleted: false,
  last_write_at: ms(T1),
  last_writer: A,
  created_at: ms(T1),
  updated_at: ms(T1),
};
const pushBudget = await (async () => {
  try {
    return await pushPull(pgClient(A), 'budget_items', [localBudget], { now: T1, writer: A });
  } catch (error) {
    return { error };
  }
})();
ok(
  !pushBudget.error && pushBudget.pushed === 1,
  `A pushes a budget item with a max-precision amount (${
    pushBudget.error?.code ?? pushBudget.error?.message ?? `pushed ${pushBudget.pushed}`
  })`,
);

const storedBudget = await rows(
  'select amount::text as amount, tax_rate::text as tax_rate from public.budget_items where id = $1',
  [budgetA],
);
ok(
  storedBudget.length === 1 && storedBudget[0].amount === '9999999999.99',
  `the amount keeps every digit and every cent (${storedBudget[0]?.amount})`,
);
ok(
  storedBudget[0] && storedBudget[0].tax_rate === '0.1050',
  `the tax rate keeps four decimals, not 0.11 (${storedBudget[0]?.tax_rate})`,
);

const pullBudgetB = await pushPull(pgClient(B), 'budget_items', [], {});
ok(
  !pullBudgetB.pulled.some((r) => r.id === budgetA),
  "B never pulls A's budget item",
);

await db.close();

console.log(`\nTwo-user sync integration: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
