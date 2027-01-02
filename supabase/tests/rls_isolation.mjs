// RLS isolation tests for EventOps (HITO 1).
//
// Runs real PostgreSQL (PGlite, WASM) with real roles and JWT claims:
//   * anon          -> unauthenticated client
//   * authenticated -> mobile client carrying a Supabase JWT (sub = user id)
//   * service_role  -> backend only, BYPASSRLS (POST /rsvp path)
//
// The test applies schema.sql + migrations in order, seeds two independent
// owners, then asserts cross-tenant reads/writes are blocked by RLS. It never
// uses a superuser to prove isolation: every assertion runs under SET ROLE.
//
// Usage: npm run test:rls   (or: node supabase/tests/rls_isolation.mjs)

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

async function rejects(fn, name) {
  try {
    await fn();
    failed += 1;
    console.error(`not ok - ${name} (expected rejection, got success)`);
  } catch {
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  }
}

async function noAccess(fn, name) {
  try {
    const rows = await fn();
    ok(rows.length === 0, `${name} (no rows)`);
  } catch {
    ok(true, `${name} (rejected)`);
  }
}

// Denegación de RLS comprobada por código: un error ajeno (FK, sintaxis) no
// debe contar como "aislamiento verificado".
async function denied(fn, name) {
  try {
    await fn();
    ok(false, `${name} (expected denial, got success)`);
  } catch (e) {
    ok(e?.code === '42501', `${name} (42501, got ${e?.code ?? e?.message})`);
  }
}

/** Rechazo por código concreto (validación de argumentos, FK, ...). */
async function rejectsWith(fn, code, name) {
  try {
    await fn();
    ok(false, `${name} (expected ${code}, got success)`);
  } catch (e) {
    ok(e?.code === code, `${name} (${code}, got ${e?.code ?? e?.message})`);
  }
}

const sameSet = (actual, expected) => {
  const a = [...actual].sort().join('|');
  const b = [...expected].sort().join('|');
  return a === b;
};

const db = new PGlite();
await db.waitReady;

// HITO 107: declarados antes del `try` del cuerpo para que el resumen y las
// guardas estructurales (que corren después del `catch`) los sigan viendo.
const dataTables = "'events','guests','providers','budget_items','timeline_nodes','audit_logs'";

async function as(role, userId, fn, email) {
  await db.exec('reset role');
  const claims = userId
    ? JSON.stringify(email ? { sub: userId, role, email } : { sub: userId, role })
    : '';
  await db.query("select set_config('request.jwt.claims', $1, false)", [claims]);
  await db.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claims', '', false)");
  }
}

const rows = async (sql, params = []) => (await db.query(sql, params)).rows;

// HITO 107: el cuerpo del suite es lineal y su estado está encadenado, así que
// una excepción inesperada en un paso de preparación abortaba la corrida
// entera: sin resumen, sin código de salida legible y —lo más grave— sin llegar
// nunca a las guardas estructurales del HITO 106 que van al final. Una política
// permisiva quedaba así reportada como un crash en vez de como un fallo.
//
// El cuerpo se ejecuta dentro de este `try`. Un error inesperado no se silencia:
// se anota y la aserción `HITO 107` de más abajo lo cuenta como fallo. Lo que
// sigue después del `catch` (guardas estructurales + resumen) siempre corre.
//
// Límite honesto: no se reanuda la ejecución. Las aserciones posteriores a la
// excepción no se ejecutan, porque su estado depende del paso que falló.
let aborted = null;
try {

// Supabase-compatible auth emulation: auth.uid() reads the JWT claims GUC.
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

// Apply the project schema and every migration in order.
await db.exec(readSql('supabase/schema.sql'));

// HITO 59: una instalación nueva (schema.sql, antes de migrar) ya nace con la
// alícuota canónica como fracción; 0018 además migra bases existentes.
const freshTax = (
  await db.query(
    `select column_default, is_nullable, numeric_scale
       from information_schema.columns
      where table_schema = 'public' and table_name = 'budget_items'
        and column_name = 'tax_rate'`,
  )
).rows[0];
ok(
  Number(freshTax.column_default) === 0.21 && freshTax.is_nullable === 'NO' && freshTax.numeric_scale === 4,
  `HITO 59: fresh install starts at 0.2100 numeric(5,4) (got ${freshTax.column_default}, nullable=${freshTax.is_nullable}, scale=${freshTax.numeric_scale})`,
);
await db.exec(readSql('supabase/migrations/0002_soft_delete_lww.sql'));
await db.exec(readSql('supabase/migrations/0003_rls_owner_isolation.sql'));
await db.exec(readSql('supabase/migrations/0004_uniform_sync_columns.sql'));
await db.exec(readSql('supabase/migrations/0005_timeline_provider_tenant_guard.sql'));
await db.exec(readSql('supabase/migrations/0006_server_updated_at.sql'));
await db.exec(readSql('supabase/migrations/0007_cursor_indexes.sql'));
await db.exec(readSql('supabase/migrations/0008_audit_all_entities.sql'));

// HITO 18: filas previas a 0009 con slug nulo y con slug corto, para probar el
// backfill de la migración (no solo el DEFAULT).
const legacyOwner = randomUUID();
const legacyEvent = randomUUID();
const legacyNullGuest = randomUUID();
const legacyShortGuest = randomUUID();
await db.query(
  `insert into public.events (id, owner_id, name, event_date) values ($1, $2, 'Legacy', now())`,
  [legacyEvent, legacyOwner],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug) values
     ($1, $3, 'Legacy null', null),
     ($2, $3, 'Legacy short', 'ana')`,
  [legacyNullGuest, legacyShortGuest, legacyEvent],
);
await db.exec(readSql('supabase/migrations/0009_invite_slug_capability.sql'));

// HITO 20: colaboradores por evento.
await db.exec(readSql('supabase/migrations/0010_event_members.sql'));

// HITO 22: LWW aplicado en la base.
await db.exec(readSql('supabase/migrations/0011_lww_enforcement.sql'));
await db.exec(readSql('supabase/migrations/0012_rsvp_public_write.sql'));

// HITO 33: invitaciones para personas sin cuenta.
await db.exec(readSql('supabase/migrations/0013_event_invitations.sql'));
await db.exec(readSql('supabase/migrations/0014_provider_dependency_tenant_guard.sql'));

// HITO 41: fila de auditoría anterior a 0015 (sin reloj de pull) para probar el
// backfill: si la migración la fechara "ahora", un dispositivo nuevo perdería
// toda la historia previa.
const legacyAudit = randomUUID();
await db.query(
  `insert into public.audit_logs (id, event_id, actor, action, entity, entity_id, created_at)
   values ($1, $2, 'legacy', 'INSERT', 'guests', 'g-legacy', '2020-01-02T03:04:05Z')`,
  [legacyAudit, legacyEvent],
);
// HITO 41: la bitácora de auditoría se trae por pull (updated_at).
await db.exec(readSql('supabase/migrations/0015_audit_logs_pull.sql'));

const backfilled = (
  await db.query(
    `select extract(epoch from updated_at)::bigint as u, extract(epoch from created_at)::bigint as c
       from public.audit_logs where id = $1`,
    [legacyAudit],
  )
).rows;
ok(backfilled[0].u === backfilled[0].c, 'HITO 41: 0015 backfills updated_at from created_at');

// HITO 57: fila de auditoría HISTÓRICA (pre-0016) con una capacidad en claro,
// para probar el scrub. Debe quedar sin `invite_slug` tras aplicar la migración.
const legacyCapAudit = randomUUID();
await db.query(
  `insert into public.audit_logs (id, event_id, actor, action, entity, entity_id, diff)
   values ($1, $2, 'legacy', 'UPDATE', 'guests', 'g-legacy',
           jsonb_build_object('old', jsonb_build_object('invite_slug', 'leak-old'),
                              'new', jsonb_build_object('invite_slug', 'leak-new')))`,
  [legacyCapAudit, legacyEvent],
);
await db.exec(readSql('supabase/migrations/0016_redact_audit_capabilities.sql'));

const scrubbed = (
  await db.query('select diff from public.audit_logs where id = $1', [legacyCapAudit])
).rows[0].diff;
ok(
  !('invite_slug' in (scrubbed.new ?? {})) && !('invite_slug' in (scrubbed.old ?? {})),
  'HITO 57: 0016 scrubs historical invite_slug from the audit diff',
);

// HITO 58: los clientes no borran en físico (la baja viaja como tombstone).
await db.exec(readSql('supabase/migrations/0017_no_client_hard_deletes.sql'));

// HITO 59: filas HISTÓRICAS con IVA en porcentaje (21 y 10.5) antes de 0018,
// para probar la normalización de datos, no solo el DEFAULT.
const legacyPct = randomUUID();
const legacyHalf = randomUUID();

// Reproduce la forma HISTÓRICA de la columna (numeric(5,2) con default 21.00 y
// sin CHECK): una base real que todavía no aplicó 0018 es la que migra.
await db.exec(`
  alter table public.budget_items drop constraint if exists budget_items_tax_rate_check;
  alter table public.budget_items alter column tax_rate drop not null;
  alter table public.budget_items alter column tax_rate set default 21.00;
  alter table public.budget_items alter column tax_rate type numeric(7,4);
`);
await db.query(
  `insert into public.budget_items (id, event_id, concept, amount, tax_rate)
   values ($1, $3, 'legacy 21%', 100, 21.00), ($2, $3, 'legacy 10.5%', 100, 10.50)`,
  [legacyPct, legacyHalf, legacyEvent],
);

await db.exec(readSql('supabase/migrations/0018_budget_tax_rate_fraction.sql'));

// HITO 60: rate-limit atómico compartido (tabla privada + RPC service_role-only).
await db.exec(readSql('supabase/migrations/0019_atomic_rate_limit.sql'));

// HITO 61: lectura pública de una invitación por slug (RPC service_role-only).
await db.exec(readSql('supabase/migrations/0020_public_invitation_read.sql'));

// HITO 62: poda programada del limitador (no-op sin pg_cron, que es el caso acá).
await db.exec(readSql('supabase/migrations/0021_schedule_rate_limit_prune.sql'));

// HITO 67: rotar invite_slug deja un evento de auditoría explícito (action=ROTATE).
await db.exec(readSql('supabase/migrations/0022_audit_invite_rotation.sql'));

// HITO 68: sonda de salud del job de poda del limitador.
await db.exec(readSql('supabase/migrations/0023_prune_job_observability.sql'));
// HITO 71: dedupe persistente de entregas del webhook de pagos.
await db.exec(readSql('supabase/migrations/0024_webhook_delivery_dedupe.sql'));
await db.exec(readSql('supabase/migrations/0025_payments_ledger.sql'));
// HITO 73: el dueño puede leer los pagos de sus eventos (vista + RLS).
await db.exec(readSql('supabase/migrations/0026_payments_owner_read.sql'));
// HITO 83: cursor persistente del barrido de conciliación.
await db.exec(readSql('supabase/migrations/0027_payment_reconcile_cursor.sql'));
// HITO 87: borrar un evento cascadea a sus hijos (trigger AFTER UPDATE).
await db.exec(readSql('supabase/migrations/0028_event_soft_delete_cascade.sql'));
// HITO 88: la papelera restaura el evento y los hijos que borró la cascada.
await db.exec(readSql('supabase/migrations/0029_event_restore_cascade.sql'));
// HITO 90: restaurar una fila hija borrada por error (RPC INVOKER + RLS).
await db.exec(readSql('supabase/migrations/0030_child_restore.sql'));
// HITO 100: `timeline_nodes.created_at` (el push la enviaba y 42703 la rechazaba).
await db.exec(readSql('supabase/migrations/0031_timeline_created_at.sql'));
// HITO 102: `created_at` / `updated_at` obligatorios (el pull los exige).
await db.exec(readSql('supabase/migrations/0032_required_timestamps_not_null.sql'));
// HITO 105: el ancla de tenencia y los valores con DEFAULT dejan de admitir
// NULL (el pull exige un valor en esas columnas locales).
await db.exec(readSql('supabase/migrations/0033_child_tenant_anchor_not_null.sql'));
await db.exec(readSql('supabase/migrations/0034_lww_clock_sanity.sql'));
// HITO 114: la cota del reloj LWW conserva el paso "+1 ms" de la cascada.
await db.exec(readSql('supabase/migrations/0035_lww_cap_keeps_cascade_step.sql'));

const legacyRates = Object.fromEntries(
  (
    await db.query(
      'select id, tax_rate from public.budget_items where id = any($1::uuid[])',
      [[legacyPct, legacyHalf]],
    )
  ).rows.map((r) => [r.id, Number(r.tax_rate)]),
);
ok(legacyRates[legacyPct] === 0.21, 'HITO 59: 0018 normaliza 21.00 -> 0.2100');
ok(
  Math.abs(legacyRates[legacyHalf] - 0.105) < 1e-9,
  `HITO 59: 0018 keeps 10.5% as 0.105 (no 0.11 rounding), got ${legacyRates[legacyHalf]}`,
);

const taxMeta = (
  await db.query(
    `select data_type, numeric_precision, numeric_scale, column_default, is_nullable
       from information_schema.columns
      where table_schema = 'public' and table_name = 'budget_items'
        and column_name = 'tax_rate'`,
  )
).rows[0];
ok(
  taxMeta.data_type === 'numeric' &&
    taxMeta.numeric_precision === 5 &&
    taxMeta.numeric_scale === 4,
  `HITO 59: tax_rate is numeric(5,4) (got ${taxMeta.data_type}(${taxMeta.numeric_precision},${taxMeta.numeric_scale}))`,
);
ok(
  String(taxMeta.column_default).includes('0.21') && taxMeta.is_nullable === 'NO',
  `HITO 59: default 0.2100 + NOT NULL (got ${taxMeta.column_default}, nullable=${taxMeta.is_nullable})`,
);

const defaultedId = randomUUID();
await db.query(
  `insert into public.budget_items (id, event_id, concept, amount)
   values ($1, $2, 'sin alícuota', 1)`,
  [defaultedId, legacyEvent],
);
const defaultedRate = Number(
  (await db.query('select tax_rate from public.budget_items where id = $1', [defaultedId])).rows[0]
    .tax_rate,
);
ok(defaultedRate === 0.21, `HITO 59: default applies 0.21, not 21 (got ${defaultedRate})`);

await rejects(
  () =>
    db.query(
      `insert into public.budget_items (event_id, concept, amount, tax_rate)
       values ($1, 'porcentaje', 1, 21)`,
      [legacyEvent],
    ),
  'HITO 59: 0018 rejects a percentage value (21)',
);
await rejects(
  () =>
    db.query(
      `insert into public.budget_items (event_id, concept, amount, tax_rate)
       values ($1, 'fuera de rango', 1, 1.5)`,
      [legacyEvent],
    ),
  'HITO 59: 0018 rejects a rate above 1',
);
await db.query(
  `insert into public.budget_items (event_id, concept, amount, tax_rate)
   values ($1, '10.5%', 1, 0.105)`,
  [legacyEvent],
);
ok(true, 'HITO 59: 0.105 is accepted as a canonical rate');

const leftoverDeletePolicies = (
  await db.query(
    `select tablename, policyname from pg_policies
      where schemaname = 'public' and cmd = 'DELETE'
        and tablename in (${dataTables})`,
  )
).rows;
ok(
  leftoverDeletePolicies.length === 0,
  `HITO 58: 0017 drops every client DELETE policy on event data (left: ${
    leftoverDeletePolicies.map((p) => `${p.tablename}.${p.policyname}`).join(', ') || 'none'
  })`,
);

const privs = (
  await db.query(
    `select has_table_privilege('authenticated', 'public.events', 'DELETE') as auth_events,
            has_table_privilege('authenticated', 'public.guests', 'DELETE') as auth_guests,
            has_table_privilege('authenticated', 'public.audit_logs', 'DELETE') as auth_audit,
            has_table_privilege('service_role', 'public.guests', 'DELETE') as svc_guests`,
  )
).rows[0];
ok(
  privs.auth_events === false && privs.auth_guests === false && privs.auth_audit === false,
  'HITO 58: authenticated has no DELETE privilege on event data',
);
ok(privs.svc_guests === true, 'HITO 58: service_role keeps DELETE for backend purges');

const keepDeletePolicies = (
  await db.query(
    `select tablename, policyname from pg_policies
      where schemaname = 'public' and cmd = 'DELETE'
        and tablename in ('event_members', 'event_invitations')`,
  )
).rows;
ok(
  keepDeletePolicies.length >= 2,
  'HITO 58: membership/invitation DELETE policies are untouched (access revocation)',
);


// ---- Fixtures: two independent owners -------------------------------------
const A = randomUUID();
const B = randomUUID();
const evA1 = randomUUID();
const evA2 = randomUUID();
const evB1 = randomUUID();
const gA1 = randomUUID();
const gB1 = randomUUID();
const pA1 = randomUUID();
const pB1 = randomUUID();
const bA1 = randomUUID();
const bB1 = randomUUID();
const tA1 = randomUUID();
const tB1 = randomUUID();

await db.query(
  `insert into public.events (id, owner_id, name, event_date) values
     ($1, $2, 'A1', now()), ($3, $2, 'A2', now()), ($4, $5, 'B1', now())`,
  [evA1, A, evA2, evB1, B],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug) values
     ($1, $2, 'Guest A', 'slug-a-1'), ($3, $4, 'Guest B', 'slug-b-1')`,
  [gA1, evA1, gB1, evB1],
);
await db.query(
  `insert into public.providers (id, event_id, category, name, qr_token) values
     ($1, $2, 'catering', 'Prov A', 'qr-a-1'), ($3, $4, 'catering', 'Prov B', 'qr-b-1')`,
  [pA1, evA1, pB1, evB1],
);
await db.query(
  `insert into public.budget_items (id, event_id, concept, amount) values
     ($1, $2, 'Budget A', 100), ($3, $4, 'Budget B', 200)`,
  [bA1, evA1, bB1, evB1],
);
await db.query(
  `insert into public.timeline_nodes (id, event_id, title, starts_at, ends_at) values
     ($1, $2, 'Timeline A', now(), now() + interval '1 hour'),
     ($3, $4, 'Timeline B', now(), now() + interval '1 hour')`,
  [tA1, evA1, tB1, evB1],
);

// ---- Owner A: reads only its own rows -------------------------------------
ok(
  sameSet((await as('authenticated', A, () => rows('select id from public.events'))).map((r) => r.id), [evA1, evA2]),
  'A only reads its own events',
);
ok(
  sameSet((await as('authenticated', A, () => rows('select id from public.guests'))).map((r) => r.id), [gA1]),
  'A only reads its own guests',
);
ok(
  sameSet((await as('authenticated', A, () => rows('select id from public.providers'))).map((r) => r.id), [pA1]),
  'A only reads its own providers',
);
ok(
  sameSet((await as('authenticated', A, () => rows('select id from public.budget_items'))).map((r) => r.id), [bA1]),
  'A only reads its own budget items',
);
ok(
  sameSet((await as('authenticated', A, () => rows('select id from public.timeline_nodes'))).map((r) => r.id), [tA1]),
  'A only reads its own timeline nodes',
);

// ---- Owner B: symmetric isolation -----------------------------------------
ok(
  sameSet((await as('authenticated', B, () => rows('select id from public.events'))).map((r) => r.id), [evB1]),
  'B only reads its own events',
);
ok(
  sameSet((await as('authenticated', B, () => rows('select id from public.guests'))).map((r) => r.id), [gB1]),
  'B only reads its own guests',
);
ok(
  (await as('authenticated', B, () => rows('update public.events set name = $1 where id = $2 returning id', ['x', evA1]))).length === 0,
  'B cannot update an event owned by A',
);

// ---- A cannot mutate B's rows ---------------------------------------------
ok(
  (await as('authenticated', A, () => rows('update public.events set name = $1 where id = $2 returning id', ['hacked', evB1]))).length === 0,
  'A cannot update an event owned by B',
);
// HITO 58: el borrado físico ya no está concedido a ningún cliente, así que la
// negativa es de privilegio (42501) y no "0 filas por RLS".
await denied(
  () => as('authenticated', A, () => rows('delete from public.events where id = $1 returning id', [evB1])),
  'A cannot delete an event owned by B (no DELETE privilege)',
);
ok(
  (await as('authenticated', A, () => rows('update public.guests set full_name = $1 where id = $2 returning id', ['x', gB1]))).length === 0,
  'A cannot update a guest owned by B',
);
await denied(
  () => as('authenticated', A, () => rows('delete from public.guests where id = $1 returning id', [gB1])),
  'A cannot delete a guest owned by B (no DELETE privilege)',
);
await denied(
  () => as('authenticated', A, () => rows('delete from public.timeline_nodes where id = $1 returning id', [tB1])),
  'A cannot delete a timeline node owned by B (no DELETE privilege)',
);
await denied(
  () => as('anon', null, () => rows('delete from public.guests where id = $1 returning id', [gA1])),
  'HITO 58: anon cannot delete a guest',
);

// ---- A cannot attach new/edited rows to B's event -------------------------
await rejects(
  () => as('authenticated', A, () => rows(`insert into public.guests (event_id, full_name) values ($1, 'intruder')`, [evB1])),
  'A cannot insert a guest into B event',
);
await rejects(
  () => as('authenticated', A, () => rows(`insert into public.providers (event_id, category, name, qr_token) values ($1, 'c', 'n', 'qr-intruder')`, [evB1])),
  'A cannot insert a provider into B event',
);
await rejects(
  () => as('authenticated', A, () => rows('update public.guests set event_id = $1 where id = $2', [evB1, gA1])),
  'A cannot move its own guest to B event',
);
await rejects(
  () => as('authenticated', A, () => rows('update public.budget_items set event_id = $1 where id = $2', [evB1, bA1])),
  'A cannot move its own budget item to B event',
);

// ---- 0005: timeline_nodes.provider_id no cruza de inquilino ----------------
await rejects(
  () => as('authenticated', A, () => rows(
    `insert into public.timeline_nodes (event_id, provider_id, title, starts_at, ends_at)
     values ($1, $2, 'intruder', now(), now())`, [evA1, pB1])),
  'A cannot attach a timeline node to B provider',
);
await rejects(
  () => as('authenticated', A, () => rows(
    'update public.timeline_nodes set provider_id = $1 where id = $2', [pB1, tA1])),
  'A cannot move its own timeline node to B provider',
);
ok(
  (await as('authenticated', A, () => rows(
    'update public.timeline_nodes set provider_id = $1 where id = $2 returning id', [pA1, tA1]))).length === 1,
  'A can attach its own provider to its own timeline node',
);

// ---- 0014: providers.depends_on no cruza de inquilino ----------------------
// Sin guard, A deja una referencia al provider de B: fuga latente para
// cualquier join, bloqueo del borrado de B (FK NO ACTION) y oráculo de UUID.
await denied(
  () => as('authenticated', A, () => rows(
    `insert into public.providers (event_id, category, name, qr_token, depends_on)
     values ($1, 'audio', 'dep', 'qr-dep-cross', $2)`, [evA1, pB1])),
  'A cannot create a provider depending on B provider',
);
await denied(
  () => as('authenticated', A, () => rows(
    'update public.providers set depends_on = $1 where id = $2', [pB1, pA1])),
  'A cannot move its own provider dependency to B provider',
);
ok(
  (await as('authenticated', A, () => rows(
    `insert into public.providers (event_id, category, name, qr_token, depends_on)
     values ($1, 'audio', 'dep-own', 'qr-dep-own', $2) returning id`, [evA1, pA1]))).length === 1,
  'A can depend on its own provider',
);
ok(
  (await as('authenticated', A, () => rows(
    `insert into public.providers (event_id, category, name, qr_token, depends_on)
     values ($1, 'audio', 'dep-null', 'qr-dep-null', null) returning id`, [evA1]))).length === 1,
  'A can create a provider without dependency',
);
await rejects(
  () => as('authenticated', A, () => rows('update public.events set owner_id = $1 where id = $2', [B, evA2])),
  'A cannot hand its own event to B',
);

// ---- The legitimate owner can operate -------------------------------------
// Va a evA2 (el evento que C no colabora) porque el tombstone NO desaparece de
// la tabla: sigue visible por RLS. Sembrarlo en evA1 rompería los conteos que
// el bloque de colaboradores hace después.
const inserted = await as('authenticated', A, () =>
  rows(`insert into public.guests (event_id, full_name) values ($1, 'new guest') returning id`, [evA2]),
);
ok(inserted.length === 1, 'A can insert a guest into its own event');
const newGuestId = inserted[0]?.id;
ok(
  (await as('authenticated', A, () => rows('update public.guests set full_name = $1 where id = $2 returning id', ['renamed', newGuestId]))).length === 1,
  'A can update its own guest',
);
// HITO 58: la baja del dueño es un tombstone (UPDATE is_deleted), no un DELETE.
await denied(
  () => as('authenticated', A, () => rows('delete from public.guests where id = $1 returning id', [newGuestId])),
  'HITO 58: the owner cannot hard delete its own guest either',
);
ok(
  (await as('authenticated', A, () => rows(
    'update public.guests set is_deleted = true where id = $1 returning id, is_deleted', [newGuestId]))).length === 1,
  'HITO 58: the owner can still tombstone its own guest (is_deleted = true)',
);
ok(
  (await as('authenticated', A, () => rows(
    'select is_deleted from public.guests where id = $1', [newGuestId])))[0]?.is_deleted === true,
  'HITO 58: the tombstone row survives in the table (no physical delete)',
);
const autoEvent = await as('authenticated', A, () =>
  rows(`insert into public.events (name, event_date) values ('auto', now()) returning id, owner_id`),
);
ok(autoEvent.length === 1 && autoEvent[0].owner_id === A, 'event insert defaults owner_id to auth.uid()');

// ---- Unauthenticated (anon) has no access ---------------------------------
await noAccess(() => as('anon', null, () => rows('select id from public.guests')), 'anon cannot read guests');
await noAccess(() => as('anon', null, () => rows('select id from public.events')), 'anon cannot read events');
await noAccess(() => as('anon', null, () => rows('select id from public.audit_logs')), 'anon cannot read audit logs');
await rejects(
  () => as('anon', null, () => rows(`insert into public.guests (event_id, full_name) values ($1, 'anon')`, [evA1])),
  'anon cannot insert guests',
);

// ---- authenticated without JWT claims cannot operate ----------------------
ok(
  (await as('authenticated', null, () => rows('select id from public.events'))).length === 0,
  'authenticated without claims reads no events',
);
await rejects(
  () => as('authenticated', null, () => rows(`insert into public.events (name, event_date) values ('noauth', now())`)),
  'authenticated without claims cannot insert events',
);

// ---- Audit logs: owner-only reads, trigger writes -------------------------
const aEvents = (await as('authenticated', A, () => rows('select id from public.events'))).map((r) => r.id);
const aAudit = await as('authenticated', A, () => rows('select event_id from public.audit_logs'));
ok(
  aAudit.length > 0 && aAudit.every((r) => aEvents.includes(r.event_id)),
  'A only reads audit logs of its own events',
);
const bEvents = (await as('authenticated', B, () => rows('select id from public.events'))).map((r) => r.id);
const bAudit = await as('authenticated', B, () => rows('select event_id from public.audit_logs'));
ok(
  bAudit.length > 0 && bAudit.every((r) => bEvents.includes(r.event_id)),
  'B only reads audit logs of its own events',
);
await rejects(
  () =>
    as('authenticated', A, () =>
      rows(
        `insert into public.audit_logs (event_id, actor, action, entity, entity_id) values ($1, 'x', 'INSERT', 'x', '1')`,
        [evA1],
      ),
    ),
  'A cannot write audit logs directly',
);
const auditClock = (
  await db.query('select count(*)::int as n from public.audit_logs where updated_at is null')
).rows[0].n;
ok(auditClock === 0, 'HITO 41: every audit row carries a pull clock (updated_at)');

// ---- HITO 10: every entity is audited (INSERT/UPDATE/DELETE) --------------
async function auditCount(entity, entityId, action) {
  const r = await db.query(
    `select count(*)::int as n from public.audit_logs
     where entity = $1 and entity_id = $2 and action = $3`,
    [entity, entityId, action],
  );
  return r.rows[0].n;
}

await as('authenticated', A, () => rows('update public.events set name = $1 where id = $2', ['A1 renombrado', evA1]));
ok((await auditCount('events', evA1, 'UPDATE')) >= 1, 'HITO 10: events UPDATE is audited');

await as('authenticated', A, () => rows('update public.guests set full_name = $1 where id = $2', ['Guest A editado', gA1]));
ok((await auditCount('guests', gA1, 'UPDATE')) >= 1, 'HITO 10: guests UPDATE is audited');

await as('authenticated', A, () => rows('update public.providers set status = $1 where id = $2', ['confirmed', pA1]));
ok((await auditCount('providers', pA1, 'UPDATE')) >= 1, 'HITO 10: providers UPDATE is audited');

await as('authenticated', A, () => rows('update public.budget_items set amount = $1 where id = $2', [150, bA1]));
ok((await auditCount('budget_items', bA1, 'UPDATE')) >= 1, 'HITO 10: budget_items UPDATE is audited');

await as('authenticated', A, () => rows('update public.timeline_nodes set title = $1 where id = $2', ['Timeline A editado', tA1]));
ok((await auditCount('timeline_nodes', tA1, 'UPDATE')) >= 1, 'HITO 10: timeline_nodes UPDATE is audited');

const tmpProv = randomUUID();
await as('authenticated', A, () => rows(
  'insert into public.providers (id, event_id, category, name, qr_token) values ($1,$2,$3,$4,$5)',
  [tmpProv, evA1, 'music', 'Temp', 'qr-temp'],
));
ok((await auditCount('providers', tmpProv, 'INSERT')) === 1, 'HITO 10: provider INSERT is audited');
// HITO 58: el cliente ya no borra en físico. El trigger DELETE sigue vivo para
// purgas del backend (superusuario/service_role), así que lo probamos así.
await denied(
  () => as('authenticated', A, () => rows('delete from public.providers where id = $1', [tmpProv])),
  'HITO 58: the owner cannot hard delete a provider',
);
await db.query('delete from public.providers where id = $1', [tmpProv]);
ok((await auditCount('providers', tmpProv, 'DELETE')) === 1, 'HITO 10: provider DELETE is audited (admin path)');
await denied(
  () => as('authenticated', A, () => rows('delete from public.audit_logs where event_id = $1', [evA1])),
  'HITO 58: the audit trail is append-only for clients',
);

const actorRows = await db.query(
  `select actor from public.audit_logs
   where entity = 'providers' and entity_id = $1 and action = 'UPDATE'`,
  [pA1],
);
ok(
  actorRows.rows.length >= 1 && actorRows.rows.every((r) => r.actor === A),
  'HITO 10: audit actor is the JWT sub',
);

// ---- HITO 57: la auditoría no filtra capacidades ni PII -------------------
async function lastAuditDiff(entity, entityId, action) {
  const r = await db.query(
    `select diff from public.audit_logs
      where entity = $1 and entity_id = $2 and action = $3
      order by created_at desc limit 1`,
    [entity, entityId, action],
  );
  return r.rows[0]?.diff ?? null;
}

await as('authenticated', A, () => rows(
  'update public.guests set rsvp_status = $1, phone = $2 where id = $3',
  ['confirmed', '+5491100000000', gA1],
));
await as('authenticated', A, () => rows(
  'update public.providers set status = $1 where id = $2',
  ['in_transit', pA1],
));
await as('authenticated', A, () => rows(
  'update public.events set venue = $1 where id = $2',
  ['Salón Secreto', evA1],
));

const guestDiff = await lastAuditDiff('guests', gA1, 'UPDATE');
ok(
  guestDiff
    && !('invite_slug' in guestDiff.new)
    && !('full_name' in guestDiff.new)
    && !('phone' in guestDiff.new)
    && !('dietary' in guestDiff.new),
  'HITO 57: guests audit diff omits invite_slug/full_name/phone/dietary',
);
ok(guestDiff && 'rsvp_status' in guestDiff.new,
  'HITO 57: guests audit diff keeps non-sensitive fields (rsvp_status)');

const provDiff = await lastAuditDiff('providers', pA1, 'UPDATE');
ok(
  provDiff && !('qr_token' in provDiff.new) && !('phone' in provDiff.new),
  'HITO 57: providers audit diff omits qr_token/phone',
);
ok(provDiff && 'status' in provDiff.new,
  'HITO 57: providers audit diff keeps non-sensitive fields (status)');

const eventDiff = await lastAuditDiff('events', evA1, 'UPDATE');
ok(eventDiff && !('venue' in eventDiff.new),
  'HITO 57: events audit diff omits venue');
ok(eventDiff && 'name' in eventDiff.new,
  'HITO 57: events audit diff keeps non-sensitive fields (name)');

// El redactor no es una API del cliente: sólo lo llama el trigger.
await denied(
  () => as('authenticated', A, () => rows(
    `select public.redact_audit_row('guests', '{"invite_slug":"x"}'::jsonb)`,
  )),
  'HITO 57: authenticated cannot execute redact_audit_row',
);

// ---- service_role keeps full access for the backend RSVP path -------------
const svcGuests = await as('service_role', null, () => rows('select id from public.guests'));
ok(
  svcGuests.some((r) => r.id === gA1) && svcGuests.some((r) => r.id === gB1),
  'service_role bypasses RLS (backend /rsvp path)',
);

// ---- schema mirror completeness + idempotencia (HITO 2) -------------------
const syncCols = await db.query(`
  select table_name, column_name
  from information_schema.columns
  where table_schema = 'public'
    and table_name in ('events', 'guests', 'providers', 'budget_items', 'timeline_nodes')
    and column_name in ('is_deleted', 'last_write_at', 'last_writer')
`);
ok(
  syncCols.rows.length === 15,
  'all sync tables expose is_deleted/last_write_at/last_writer',
);

const ownerCol = await db.query(`
  select 1 from information_schema.columns
  where table_schema = 'public' and table_name = 'events' and column_name = 'owner_id'
`);
ok(ownerCol.rows.length === 1, 'events has owner_id for the local mirror');

// ---- HITO 8: índices de cursor (cubren también tombstones) -----------------
const cursorIdx = await db.query(`
  select indexname from pg_indexes
  where schemaname = 'public' and indexname in (
    'idx_events_updated_at', 'idx_guests_updated_at', 'idx_providers_updated_at',
    'idx_budget_items_updated_at', 'idx_timeline_nodes_updated_at')
`);
ok(
  cursorIdx.rows.length === 5,
  '0007 creates an updated_at cursor index for every sync table',
);

// ---- HITO 5: el servidor es dueño de updated_at (cursor monótono) ----------
const skewId = randomUUID();
await db.query(
  `insert into public.events (id, owner_id, name, event_date, updated_at)
   values ($1, $2, 'skew', now(), '2001-01-01T00:00:00Z')`,
  [skewId, A],
);
const skewIns = await db.query('select updated_at from public.events where id = $1', [skewId]);
ok(
  new Date(skewIns.rows[0].updated_at).getTime() > Date.parse('2002-01-01T00:00:00Z'),
  'insert ignores a client-supplied past updated_at',
);

await db.query(
  `update public.events set name = 'skew2', updated_at = '2001-01-01T00:00:00Z' where id = $1`,
  [skewId],
);
const skewUpd = await db.query('select updated_at from public.events where id = $1', [skewId]);
ok(
  new Date(skewUpd.rows[0].updated_at).getTime() > Date.parse('2002-01-01T00:00:00Z'),
  'update ignores a client-supplied past updated_at',
);

// HITO 18: capability slug del RSVP público (0009).
const legacySlugs = await rows(
  'select invite_slug from public.guests where event_id = $1 order by full_name',
  [legacyEvent],
);
ok(legacySlugs.length === 2, '0009 keeps both legacy guests');
ok(
  legacySlugs.every((r) => /^[0-9a-f]{32}$/.test(r.invite_slug)),
  '0009 backfills null and short invite_slug with 128-bit hex',
);
ok(
  new Set(legacySlugs.map((r) => r.invite_slug)).size === 2,
  '0009 backfilled invite_slug values are unique',
);

const defaulted = await rows(
  `insert into public.guests (event_id, full_name) values ($1, 'Default slug') returning invite_slug`,
  [legacyEvent],
);
ok(
  /^[0-9a-f]{32}$/.test(defaulted[0].invite_slug),
  '0009 fills invite_slug by default when the insert omits it',
);
await rejects(
  () =>
    db.query(
      `insert into public.guests (event_id, full_name, invite_slug) values ($1, 'Dup', 'slug-a-1')`,
      [legacyEvent],
    ),
  '0009 rejects a duplicate invite_slug',
);
await rejects(
  () =>
    db.query(
      `insert into public.guests (event_id, full_name, invite_slug) values ($1, 'Null', null)`,
      [legacyEvent],
    ),
  '0009 rejects an explicit null invite_slug',
);
await rejects(
  () =>
    db.query(
      `insert into public.guests (event_id, full_name, invite_slug) values ($1, 'Bad', 'bad slug')`,
      [legacyEvent],
    ),
  '0009 rejects a non-URL-safe invite_slug',
);

// ---- HITO 20: colaboradores por evento -----------------------------------
// C = manager de evA1; D = staff de evA1; E = manager de evB1.
const C = randomUUID();
const D = randomUUID();
const E = randomUUID();
const F = randomUUID();
await db.query(
  `insert into public.event_members (event_id, user_id, role) values
     ($1, $2, 'manager'), ($1, $3, 'staff'), ($4, $5, 'manager')`,
  [evA1, C, D, evB1, E],
);

// Lectura: un manager/staff ve el evento compartido y sus hijos, nada más.
ok(
  sameSet((await as('authenticated', C, () => rows('select id from public.events'))).map((r) => r.id), [evA1]),
  'manager C only reads the event it collaborates on',
);
ok(
  sameSet((await as('authenticated', C, () => rows('select id from public.guests'))).map((r) => r.id), [gA1]),
  'manager C reads the guests of the shared event',
);
ok(
  sameSet((await as('authenticated', D, () => rows('select id from public.events'))).map((r) => r.id), [evA1]),
  'staff D reads the shared event',
);
ok(
  sameSet((await as('authenticated', E, () => rows('select id from public.events'))).map((r) => r.id), [evB1]),
  'manager E only reads its own shared event (B)',
);
ok(
  (await as('authenticated', E, () => rows('select id from public.events where id = $1', [evA1]))).length === 0,
  'manager E cannot read A\'s event',
);

// Escritura: manager sí, staff no.
ok(
  (await as('authenticated', C, () =>
    rows('update public.guests set full_name = $1 where id = $2 returning id', ['Guest A (edited)', gA1]),
  )).length === 1,
  'manager C can update a guest of the shared event',
);
ok(
  (await as('authenticated', D, () =>
    rows('update public.guests set full_name = $1 where id = $2 returning id', ['staff hack', gA1]),
  )).length === 0,
  'staff D cannot update a guest of the shared event',
);
await rejects(
  () =>
    as('authenticated', D, () =>
      rows(`insert into public.guests (event_id, full_name, invite_slug) values ($1, 'staff', 'staff-1')`, [evA1]),
    ),
  'staff D cannot insert guests in the shared event',
);
await denied(
  () => as('authenticated', D, () => rows('delete from public.guests where id = $1 returning id', [gA1])),
  'staff D cannot delete a guest of the shared event (no DELETE privilege)',
);

// El evento raíz sigue siendo exclusivo del propietario.
ok(
  (await as('authenticated', C, () =>
    rows('update public.events set name = $1 where id = $2 returning id', ['manager hack', evA1]),
  )).length === 0,
  'manager C cannot edit the root event',
);
await denied(
  () => as('authenticated', C, () => rows('delete from public.events where id = $1 returning id', [evA1])),
  'manager C cannot delete the root event (no DELETE privilege)',
);

// Un colaborador no puede mover un registro a un evento donde no colabora.
await rejects(
  () =>
    as('authenticated', C, () =>
      rows('update public.guests set event_id = $1 where id = $2', [evA2, gA1]),
    ),
  'manager C cannot move a guest into an event it does not collaborate on',
);

// Gestión de la plantilla: solo el propietario.
await rejects(
  () =>
    as('authenticated', C, () =>
      rows(`insert into public.event_members (event_id, user_id, role) values ($1, $2, 'staff')`, [evA1, F]),
    ),
  'manager C cannot add members',
);
await rejects(
  () =>
    as('authenticated', C, () =>
      rows(`insert into public.event_members (event_id, user_id, role) values ($1, $2, 'manager')`, [evA2, C]),
    ),
  'manager C cannot add itself to an event it does not own',
);
await rejects(
  () =>
    as('authenticated', A, () =>
      rows(`insert into public.event_members (event_id, user_id, role) values ($1, $2, 'staff')`, [evA1, A]),
    ),
  'owner cannot insert itself as a member (owner is implicit)',
);
ok(
  (await as('authenticated', A, () =>
    rows(`insert into public.event_members (event_id, user_id, role) values ($1, $2, 'staff') returning role`, [evA1, F]),
  ))[0]?.role === 'staff',
  'owner A can add a member',
);
ok(
  (await as('authenticated', A, () =>
    rows(`update public.event_members set role = 'manager' where event_id = $1 and user_id = $2 returning role`, [evA1, F]),
  ))[0]?.role === 'manager',
  'owner A can change a member role',
);
ok(
  (await as('authenticated', A, () =>
    rows('delete from public.event_members where event_id = $1 and user_id = $2 returning user_id', [evA1, F]),
  )).length === 1,
  'owner A can remove a member',
);

// La plantilla es visible para los miembros del evento, no para terceros.
ok(
  sameSet((await as('authenticated', D, () => rows('select distinct event_id from public.event_members'))).map((r) => r.event_id), [evA1]),
  'staff D sees the roster of its shared event only',
);
ok(
  (await as('authenticated', E, () => rows('select event_id from public.event_members where event_id = $1', [evA1]))).length === 0,
  'manager E cannot read A\'s roster',
);

// Auditoría: los colaboradores ven la de su evento.
ok(
  (await as('authenticated', C, () => rows('select id from public.audit_logs where event_id = $1', [evA1]))).length >= 1,
  'manager C reads the audit trail of the shared event',
);
ok(
  (await as('authenticated', C, () => rows('select id from public.audit_logs where event_id = $1', [evB1]))).length === 0,
  'manager C cannot read another tenant\'s audit trail',
);

// anon sigue sin acceso a la plantilla.
await rejects(
  () => as('anon', null, () => rows('select * from public.event_members')),
  'anon cannot read event_members',
);

// ===========================================================================
// HITO 33: invitaciones para personas sin cuenta (0013)
// ===========================================================================
const inviteeU = randomUUID();
const inviteeV = randomUUID();
const U_EMAIL = 'u.invitee@example.com';
const V_EMAIL = 'v.other@example.com';

const rpcStatus = async (userId, email, token) => {
  const out = await as('authenticated', userId, () =>
    rows('select public.accept_event_invitation($1)::text as r', [token]), email);
  return JSON.parse(out[0].r);
};

// El propietario crea una invitación para su propio evento.
const createdInvites = await as('authenticated', A, () =>
  rows(
    `insert into public.event_invitations (event_id, email, role)
     values ($1, $2, 'manager')
     returning id, token, email, role`,
    [evA1, U_EMAIL],
  ),
);
ok(
  createdInvites.length === 1 && /^[a-f0-9]{32}$/.test(createdInvites[0].token),
  '0013: owner A creates an invitation with a 128-bit hex token',
);
const inviteU = createdInvites[0];

ok(
  (await as('authenticated', A, () => rows('select id from public.event_invitations where event_id = $1', [evA1]))).length === 1,
  '0013: owner A reads the invitations of its own event',
);
ok(
  (await as('authenticated', B, () => rows('select id from public.event_invitations'))).length === 0,
  '0013: owner B cannot read another tenant\'s invitations',
);
await rejects(
  () => as('authenticated', A, () => rows(
    `insert into public.event_invitations (event_id, email, role)
     values ($1, 'x@example.com', 'staff')`,
    [evB1],
  )),
  '0013: owner A cannot create an invitation for an event of B',
);
await rejects(
  () => as('authenticated', A, () => rows(
    `insert into public.event_invitations (event_id, email, role, created_by)
     values ($1, 'x@example.com', 'staff', $2)`,
    [evA1, B],
  )),
  '0013: owner A cannot forge created_by',
);

// B crea su propia invitación; A no puede borrarla ni modificarla.
const inviteB = (await as('authenticated', B, () =>
  rows(
    `insert into public.event_invitations (event_id, email, role)
     values ($1, 'b.invitee@example.com', 'staff')
     returning id, token`,
    [evB1],
  )))[0];
ok(
  (await as('authenticated', A, () =>
    rows('delete from public.event_invitations where id = $1 returning id', [inviteB.id]))).length === 0,
  '0013: owner A cannot revoke an invitation of B',
);
ok(
  (await as('authenticated', A, () =>
    rows('update public.event_invitations set role = $1 where id = $2 returning id', ['manager', inviteB.id]))).length === 0,
  '0013: owner A cannot modify an invitation of B',
);

// El invitado no ve la tabla (no debe poder enumerar tokens).
ok(
  (await as('authenticated', inviteeU, () => rows('select id from public.event_invitations'), U_EMAIL)).length === 0,
  '0013: the invitee cannot enumerate invitations',
);
await rejects(
  () => as('authenticated', inviteeU, () => rows(
    `insert into public.event_invitations (event_id, email, role)
     values ($1, 'me@example.com', 'manager')`,
    [evA1],
  ), U_EMAIL),
  '0013: a non-owner cannot create an invitation',
);

// Antes de aceptar, el invitado no tiene acceso al evento.
ok(
  (await as('authenticated', inviteeU, () => rows('select id from public.events'), U_EMAIL)).length === 0,
  '0013: before accepting, the invitee cannot read the event',
);

// Aceptación correcta: email del JWT == email de la invitación.
const accepted = await rpcStatus(inviteeU, U_EMAIL, inviteU.token);
ok(
  accepted.status === 'accepted' && accepted.role === 'manager' && accepted.event_id === evA1,
  '0013: the invitee accepts and becomes manager of the event',
);
ok(
  (await as('authenticated', inviteeU, () => rows('select id from public.events'), U_EMAIL)).length === 1,
  '0013: after accepting, the invitee reads the event',
);
ok(
  (await as('authenticated', inviteeU, () => rows('select id from public.events where id = $1', [evB1]), U_EMAIL)).length === 0,
  '0013: the new member still cannot read another tenant',
);
ok(
  (await as('authenticated', A, () =>
    rows('select accepted_by from public.event_invitations where id = $1', [inviteU.id])))[0].accepted_by === inviteeU,
  '0013: acceptance stamps accepted_by with the caller',
);

// Email distinto: no hay membresía.
const wrongEmailInvite = (await as('authenticated', A, () =>
  rows(
    `insert into public.event_invitations (event_id, email, role)
     values ($1, 'wanted@example.com', 'staff')
     returning id, token`,
    [evA1],
  )))[0];
const mismatch = await rpcStatus(inviteeV, V_EMAIL, wrongEmailInvite.token);
ok(mismatch.status === 'email_mismatch', '0013: a different email cannot accept');
ok(
  (await as('authenticated', A, () =>
    rows('select user_id from public.event_members where user_id = $1', [inviteeV]))).length === 0,
  '0013: the mismatched email gets no membership',
);

// Token vencido.
const expiredInvite = (await as('authenticated', A, () =>
  rows(
    `insert into public.event_invitations (event_id, email, role, expires_at)
     values ($1, 'late@example.com', 'staff', now() - interval '1 hour')
     returning id, token`,
    [evA1],
  )))[0];
const late = randomUUID();
const expired = await rpcStatus(late, 'late@example.com', expiredInvite.token);
ok(expired.status === 'expired', '0013: an expired invitation is rejected');
ok(
  (await as('authenticated', A, () =>
    rows('select user_id from public.event_members where user_id = $1', [late]))).length === 0,
  '0013: an expired invitation grants no membership',
);

// Replay por otra persona.
const replay = await rpcStatus(inviteeV, V_EMAIL, inviteU.token);
ok(replay.status === 'already_used', '0013: an accepted token cannot be reused by someone else');
ok(
  (await as('authenticated', inviteeU, () => rows(
    'select public.accept_event_invitation($1)::text as r', [inviteU.token]), U_EMAIL))
    .length === 1,
  '0013: replaying your own accepted token is safe (idempotent call)',
);

// Token inexistente.
const unknown = await rpcStatus(inviteeV, V_EMAIL, 'f'.repeat(32));
ok(unknown.status === 'not_found', '0013: an unknown token is not found');

// El propietario no necesita aceptar su propia invitación.
const ownerInvite = (await as('authenticated', A, () =>
  rows(
    `insert into public.event_invitations (event_id, email, role)
     values ($1, 'owner-self@example.com', 'staff')
     returning id, token`,
    [evA1],
  )))[0];
const selfAccept = await rpcStatus(A, 'owner-self@example.com', ownerInvite.token);
ok(selfAccept.status === 'already_owner', '0013: the owner is recognized and needs no membership');

// anon no puede leer la tabla ni ejecutar la aceptación.
await rejects(
  () => as('anon', null, () => rows('select id from public.event_invitations')),
  '0013: anon cannot read event_invitations',
);
await rejects(
  () => as('anon', null, () => rows('select public.accept_event_invitation($1)', [inviteU.token])),
  '0013: anon cannot execute the acceptance function',
);

let idempotent = true;
try {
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
  await db.exec(readSql('supabase/migrations/0015_audit_logs_pull.sql'));
  await db.exec(readSql('supabase/migrations/0016_redact_audit_capabilities.sql'));
  await db.exec(readSql('supabase/migrations/0017_no_client_hard_deletes.sql'));
  await db.exec(readSql('supabase/migrations/0018_budget_tax_rate_fraction.sql'));
  await db.exec(readSql('supabase/migrations/0019_atomic_rate_limit.sql'));
  await db.exec(readSql('supabase/migrations/0020_public_invitation_read.sql'));
  await db.exec(readSql('supabase/migrations/0021_schedule_rate_limit_prune.sql'));
  await db.exec(readSql('supabase/migrations/0022_audit_invite_rotation.sql'));
  await db.exec(readSql('supabase/migrations/0023_prune_job_observability.sql'));
  await db.exec(readSql('supabase/migrations/0024_webhook_delivery_dedupe.sql'));
  await db.exec(readSql('supabase/migrations/0025_payments_ledger.sql'));
  await db.exec(readSql('supabase/migrations/0026_payments_owner_read.sql'));
  await db.exec(readSql('supabase/migrations/0027_payment_reconcile_cursor.sql'));
  await db.exec(readSql('supabase/migrations/0028_event_soft_delete_cascade.sql'));
  await db.exec(readSql('supabase/migrations/0029_event_restore_cascade.sql'));
  await db.exec(readSql('supabase/migrations/0030_child_restore.sql'));
  await db.exec(readSql('supabase/migrations/0031_timeline_created_at.sql'));
  await db.exec(readSql('supabase/migrations/0032_required_timestamps_not_null.sql'));
  await db.exec(readSql('supabase/migrations/0033_child_tenant_anchor_not_null.sql'));
await db.exec(readSql('supabase/migrations/0034_lww_clock_sanity.sql'));
// HITO 114: la cota del reloj LWW conserva el paso "+1 ms" de la cascada.
await db.exec(readSql('supabase/migrations/0035_lww_cap_keeps_cascade_step.sql'));
} catch {
  idempotent = false;
}
ok(idempotent, '0003..0033 can be applied twice (idempotent)');

// HITO 58: re-aplicar 0017 no puede reabrir el borrado (idempotente y cerrado).
const privsAfterReplay = (
  await db.query(
    `select has_table_privilege('authenticated', 'public.timeline_nodes', 'DELETE') as can_delete,
            (select count(*)::int from pg_policies
              where schemaname = 'public' and cmd = 'DELETE'
                and tablename in (${dataTables})) as delete_policies`,
  )
).rows[0];
ok(
  privsAfterReplay.can_delete === false && privsAfterReplay.delete_policies === 0,
  'HITO 58: replaying 0003..0017 keeps DELETE revoked and policies gone',
);

// ==========================================================================
// HITO 60: rate-limit atómico compartido (0019)
// ==========================================================================
// La tabla vive en `private` (fuera de la Data API). Solo service_role puede
// ejecutar la RPC; anon/authenticated no. Las aserciones corren con SET ROLE.
const rlPrivs = (
  await db.query(
    `select
       has_function_privilege('anon', 'public.consume_api_rate_limit(text,integer,integer)', 'EXECUTE') as anon_exec,
       has_function_privilege('authenticated', 'public.consume_api_rate_limit(text,integer,integer)', 'EXECUTE') as auth_exec,
       has_function_privilege('service_role', 'public.consume_api_rate_limit(text,integer,integer)', 'EXECUTE') as svc_exec,
       has_function_privilege('anon', 'public.backend_healthcheck()', 'EXECUTE') as anon_health,
       has_function_privilege('authenticated', 'public.backend_healthcheck()', 'EXECUTE') as auth_health,
       has_function_privilege('service_role', 'public.backend_healthcheck()', 'EXECUTE') as svc_health`,
  )
).rows[0];
ok(
  rlPrivs.anon_exec === false && rlPrivs.auth_exec === false && rlPrivs.svc_exec === true,
  'HITO 60: consume_api_rate_limit is service_role-only',
);
ok(
  rlPrivs.anon_health === false && rlPrivs.auth_health === false && rlPrivs.svc_health === true,
  'HITO 60: backend_healthcheck is service_role-only',
);

const rlKey = 'a'.repeat(64);
await denied(
  () => as('anon', null, () => rows('select * from public.consume_api_rate_limit($1,$2,$3)', [rlKey, 2, 60])),
  'HITO 60: anon cannot execute consume_api_rate_limit',
);
await denied(
  () => as('authenticated', A, () => rows('select * from public.consume_api_rate_limit($1,$2,$3)', [rlKey, 2, 60])),
  'HITO 60: authenticated cannot execute consume_api_rate_limit',
);
await denied(
  () => as('anon', null, () => rows('select * from private.api_rate_limits')),
  'HITO 60: anon cannot read private.api_rate_limits',
);
await denied(
  () => as('authenticated', A, () => rows('select * from private.api_rate_limits')),
  'HITO 60: authenticated cannot read private.api_rate_limits',
);

const decisions = await as('service_role', null, async () => {
  const out = [];
  for (let i = 0; i < 3; i += 1) {
    const r = (await rows('select * from public.consume_api_rate_limit($1,$2,$3)', [rlKey, 2, 60]))[0];
    out.push({ allowed: r.allowed, remaining: Number(r.remaining) });
  }
  return out;
});
ok(
  decisions[0].allowed === true && decisions[0].remaining === 1,
  `HITO 60: first request allowed with remaining=1 (got ${JSON.stringify(decisions[0])})`,
);
ok(
  decisions[1].allowed === true && decisions[1].remaining === 0,
  `HITO 60: second request allowed with remaining=0 (got ${JSON.stringify(decisions[1])})`,
);
ok(
  decisions[2].allowed === false && decisions[2].remaining === 0,
  `HITO 60: third request over limit is denied (got ${JSON.stringify(decisions[2])})`,
);

// La ventana se reinicia: si el inicio es más viejo que la ventana, vuelve a
// permitir. Se envejece la fila como superusuario (setup, no aserción de RLS).
await db.query(
  "update private.api_rate_limits set window_started_at = clock_timestamp() - interval '2 minutes' where key_hash = $1",
  [rlKey],
);
const afterWindow = await as('service_role', null, async () =>
  (await rows('select * from public.consume_api_rate_limit($1,$2,$3)', [rlKey, 2, 60]))[0],
);
ok(
  afterWindow.allowed === true && Number(afterWindow.remaining) === 1,
  'HITO 60: an expired window resets the counter',
);

await rejects(
  () => as('service_role', null, () => rows('select * from public.consume_api_rate_limit($1,$2,$3)', ['not-a-hex-key', 2, 60])),
  'HITO 60: invalid key hash is rejected',
);
await rejects(
  () => as('service_role', null, () => rows('select * from public.consume_api_rate_limit($1,$2,$3)', [rlKey, 0, 60])),
  'HITO 60: invalid limit is rejected',
);

// Poda explícita: una fila vieja desaparece; una retención absurda se rechaza.
const staleKey = 'b'.repeat(64);
await db.query(
  `insert into private.api_rate_limits (key_hash, window_started_at, request_count, updated_at)
   values ($1, clock_timestamp() - interval '3 days', 1, clock_timestamp() - interval '3 days')`,
  [staleKey],
);
const pruned = await as('service_role', null, async () =>
  Number((await rows('select public.prune_api_rate_limits($1) as n', [3600]))[0].n),
);
ok(pruned >= 1, `HITO 60: prune_api_rate_limits deletes stale rows (got ${pruned})`);
await rejects(
  () => as('service_role', null, () => rows('select public.prune_api_rate_limits($1)', [60])),
  'HITO 60: prune rejects an out-of-range retention window',
);

// ==========================================================================
// HITO 61: lectura pública de una invitación por slug (0020)
// ==========================================================================
// El slug es una capability: la RPC devuelve una única invitación con una lista
// blanca de columnas y solo la puede ejecutar service_role. anon/authenticated
// no la ejecutan y siguen sin poder leer `guests` directamente.
const invPrivs = (
  await db.query(
    `select
       has_function_privilege('anon', 'public.guest_invitation_by_slug(text)', 'EXECUTE') as anon_exec,
       has_function_privilege('authenticated', 'public.guest_invitation_by_slug(text)', 'EXECUTE') as auth_exec,
       has_function_privilege('service_role', 'public.guest_invitation_by_slug(text)', 'EXECUTE') as svc_exec`,
  )
).rows[0];
ok(
  invPrivs.anon_exec === false && invPrivs.auth_exec === false && invPrivs.svc_exec === true,
  'HITO 61: guest_invitation_by_slug is service_role-only',
);

await denied(
  () => as('anon', null, () => rows('select * from public.guest_invitation_by_slug($1)', ['slug-a-1'])),
  'HITO 61: anon cannot execute guest_invitation_by_slug',
);
await denied(
  () => as('authenticated', A, () => rows('select * from public.guest_invitation_by_slug($1)', ['slug-a-1'])),
  'HITO 61: authenticated cannot execute guest_invitation_by_slug',
);
// El límite de seguridad: aunque el usuario sea el dueño, no lee por slug; el
// acceso del cliente sigue mediado por RLS sobre `guests`.
await noAccess(
  () => as('anon', null, () => rows('select * from public.guests where invite_slug = $1', ['slug-a-1'])),
  'HITO 61: anon still cannot read guests by slug',
);

const invEvent = randomUUID();
const invGuest = randomUUID();
await db.query(
  `insert into public.events (id, owner_id, name, event_date, venue)
   values ($1, $2, 'Boda Invitación', '2026-12-31T21:00:00Z', 'Salón Azul')`,
  [invEvent, A],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug, table_id, rsvp_status)
   values ($1, $2, 'Ana Pérez', 'slug-invite-read', 'M2', 'confirmed')`,
  [invGuest, invEvent],
);

const invRow = (await as('service_role', null, () =>
  rows('select * from public.guest_invitation_by_slug($1)', ['slug-invite-read']),
))[0];
ok(
  !!invRow &&
    invRow.guest_name === 'Ana Pérez' &&
    invRow.event_name === 'Boda Invitación' &&
    invRow.venue === 'Salón Azul' &&
    invRow.table_id === 'M2' &&
    invRow.rsvp_status === 'confirmed' &&
    Number.isFinite(Date.parse(invRow.event_date)),
  `HITO 61: service_role reads the allowlisted invitation (got ${JSON.stringify(invRow)})`,
);
ok(
  sameSet(Object.keys(invRow), ['guest_name', 'event_name', 'event_date', 'venue', 'table_id', 'rsvp_status']),
  `HITO 61: the RPC returns only the allowlist columns (got ${Object.keys(invRow).join(',')})`,
);
ok(
  invRow.phone === undefined && invRow.invite_slug === undefined && invRow.dietary === undefined,
  'HITO 61: phone/slug/dietary are never exposed',
);

const unknownInv = await as('service_role', null, () =>
  rows('select * from public.guest_invitation_by_slug($1)', ['nope-nope-nope']),
);
ok(unknownInv.length === 0, 'HITO 61: an unknown slug returns no rows');

const malformedInv = await as('service_role', null, () =>
  rows('select * from public.guest_invitation_by_slug($1)', ['bad']),
);
ok(malformedInv.length === 0, 'HITO 61: a malformed slug returns no rows');

// Borrado lógico: un invitado borrado no se revela.
const softGuest = randomUUID();
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug, is_deleted)
   values ($1, $2, 'Borrado', 'slug-soft-guest', true)`,
  [softGuest, evA1],
);
ok(
  (await as('service_role', null, () =>
    rows('select * from public.guest_invitation_by_slug($1)', ['slug-soft-guest']),
  )).length === 0,
  'HITO 61: a soft-deleted guest is not revealed',
);

// Borrado lógico: un evento borrado no revela a sus invitados.
const softEvent = randomUUID();
const softEventGuest = randomUUID();
await db.query(
  `insert into public.events (id, owner_id, name, event_date, is_deleted)
   values ($1, $2, 'Evento borrado', now(), true)`,
  [softEvent, A],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug)
   values ($1, $2, 'Invitado', 'slug-soft-event')`,
  [softEventGuest, softEvent],
);
ok(
  (await as('service_role', null, () =>
    rows('select * from public.guest_invitation_by_slug($1)', ['slug-soft-event']),
  )).length === 0,
  'HITO 61: a soft-deleted event hides its guests',
);

// ---- HITO 67: la rotación de invite_slug es un evento de auditoría explícito --
// El dueño rota la capability de su propio invitado (camino real: UPDATE de
// `guests` con reloj LWW nuevo). Debe quedar `action='ROTATE'`, marcado con
// `diff.rotated=['invite_slug']`, y NUNCA con el valor del slug en el `diff`.
const OLD_SLUG = 'slug-a-1';
const NEW_SLUG = 'slug-a-rot-2';
const rotatedRows = await as('authenticated', A, () =>
  rows(
    `update public.guests
        set invite_slug = $2, last_write_at = now()
      where id = $1
      returning id`,
    [gA1, NEW_SLUG],
  ),
);
ok(rotatedRows.length === 1, 'HITO 67: the owner can rotate its own guest invite_slug');

const rotateAudit = await as('authenticated', A, () =>
  rows(
    `select action, diff from public.audit_logs
      where entity = 'guests' and entity_id = $1 and action = 'ROTATE'`,
    [gA1],
  ),
);
ok(rotateAudit.length === 1, `HITO 67: rotation writes exactly one ROTATE audit row (got ${rotateAudit.length})`);
const rotateDiff = rotateAudit[0]?.diff ?? {};
ok(
  Array.isArray(rotateDiff.rotated) && rotateDiff.rotated.includes('invite_slug'),
  `HITO 67: ROTATE row names the rotated capability (rotated=${JSON.stringify(rotateDiff.rotated)})`,
);
const rotateJson = JSON.stringify(rotateDiff);
ok(
  !rotateJson.includes(OLD_SLUG) && !rotateJson.includes(NEW_SLUG),
  'HITO 67: the audit diff never leaks the old or new invite_slug',
);
ok(
  !('invite_slug' in (rotateDiff.old ?? {})) && !('invite_slug' in (rotateDiff.new ?? {})),
  'HITO 67: old/new stay redacted (no invite_slug key)',
);

// Una edición normal del invitado (no cambia el slug) sigue siendo UPDATE y no
// lleva la marca de rotación: la distinción es precisa, no "todo es ROTATE".
await as('authenticated', A, () =>
  rows(
    `update public.guests set full_name = 'Guest A editada', last_write_at = now() where id = $1`,
    [gA1],
  ),
);
const plainUpdates = await as('authenticated', A, () =>
  rows(
    `select diff from public.audit_logs
      where entity = 'guests' and entity_id = $1 and action = 'UPDATE'
      order by created_at desc limit 1`,
    [gA1],
  ),
);
ok(
  plainUpdates.length === 1 && !('rotated' in (plainUpdates[0].diff ?? {})),
  'HITO 67: a non-slug guest edit stays UPDATE without a rotation marker',
);

// El INSERT de un invitado nuevo tampoco se marca como rotación.
const freshGuest = randomUUID();
await as('authenticated', A, () =>
  rows(
    `insert into public.guests (id, event_id, full_name, invite_slug)
     values ($1, $2, 'Nuevo', 'slug-a-fresh-9')`,
    [freshGuest, evA1],
  ),
);
const insertAudit = await as('authenticated', A, () =>
  rows(
    `select action, diff from public.audit_logs
      where entity = 'guests' and entity_id = $1`,
    [freshGuest],
  ),
);
ok(
  insertAudit.length === 1 &&
    insertAudit[0].action === 'INSERT' &&
    !('rotated' in (insertAudit[0].diff ?? {})),
  'HITO 67: creating a guest is INSERT, never ROTATE',
);
ok(
  !JSON.stringify(insertAudit[0]?.diff ?? {}).includes('slug-a-fresh-9'),
  'HITO 67: the INSERT audit diff never leaks the fresh invite_slug',
);

// ---- HITO 71: dedupe persistente del webhook (service_role-only) ----------
// El anti-replay vive en private.webhook_events y sólo se toca a través de la
// función security definer `record_webhook_delivery`; anon/authenticated no
// pueden ni ejecutarla ni leer la tabla privada.
const dedupePrivs = await rows(
  `select
     has_function_privilege('authenticated', 'public.record_webhook_delivery(text)', 'EXECUTE') as auth_exec,
     has_function_privilege('anon', 'public.record_webhook_delivery(text)', 'EXECUTE') as anon_exec,
     has_function_privilege('service_role', 'public.record_webhook_delivery(text)', 'EXECUTE') as svc_exec`,
);
ok(
  dedupePrivs[0].auth_exec === false &&
    dedupePrivs[0].anon_exec === false &&
    dedupePrivs[0].svc_exec === true,
  'HITO 71: record_webhook_delivery is service_role-only',
);

const firstDelivery = await as('service_role', null, () =>
  rows(`select public.record_webhook_delivery($1) as is_new`, ['rid-h71-1']),
);
const againDelivery = await as('service_role', null, () =>
  rows(`select public.record_webhook_delivery($1) as is_new`, ['rid-h71-1']),
);
const otherDelivery = await as('service_role', null, () =>
  rows(`select public.record_webhook_delivery($1) as is_new`, ['rid-h71-2']),
);
ok(firstDelivery[0].is_new === true, 'HITO 71: first delivery is new (true)');
ok(againDelivery[0].is_new === false, 'HITO 71: a repeated request-id is a duplicate (false)');
ok(otherDelivery[0].is_new === true, 'HITO 71: a distinct request-id is new again');

await denied(
  () => as('authenticated', A, () => rows(`select public.record_webhook_delivery($1)`, ['rid-h71-3'])),
  'HITO 71: authenticated cannot execute record_webhook_delivery',
);
await denied(
  () => as('anon', null, () => rows(`select public.record_webhook_delivery($1)`, ['rid-h71-4'])),
  'HITO 71: anon cannot execute record_webhook_delivery',
);
await noAccess(
  () => as('authenticated', A, () => rows(`select request_id from private.webhook_events`)),
  'HITO 71: private.webhook_events is not readable by authenticated',
);

// ---- HITO 72: el webhook procesa el pago (libro privado, 0025) ------------
// `record_payment` es service_role-only y aplica la regla LWW en SQL (único
// punto seguro ante dos réplicas). El libro no se expone a la Data API.
const payPrivs = (
  await rows(
    `select
       has_function_privilege('authenticated', 'public.record_payment(text,text,numeric,text,text,text,boolean,timestamptz)', 'EXECUTE') as auth_rec,
       has_function_privilege('anon', 'public.record_payment(text,text,numeric,text,text,text,boolean,timestamptz)', 'EXECUTE') as anon_rec,
       has_function_privilege('service_role', 'public.record_payment(text,text,numeric,text,text,text,boolean,timestamptz)', 'EXECUTE') as svc_rec,
       has_function_privilege('authenticated', 'public.release_webhook_delivery(text)', 'EXECUTE') as auth_rel,
       has_function_privilege('anon', 'public.release_webhook_delivery(text)', 'EXECUTE') as anon_rel,
       has_function_privilege('service_role', 'public.release_webhook_delivery(text)', 'EXECUTE') as svc_rel`,
  )
)[0];
ok(
  payPrivs.auth_rec === false && payPrivs.anon_rec === false && payPrivs.svc_rec === true,
  'HITO 72: record_payment is service_role-only',
);
ok(
  payPrivs.auth_rel === false && payPrivs.anon_rel === false && payPrivs.svc_rel === true,
  'HITO 72: release_webhook_delivery is service_role-only',
);

const recordPayment = (args) =>
  as('service_role', null, async () =>
    (await rows(`select public.record_payment($1,$2,$3,$4,$5,$6,$7,$8) as applied`, args))[0].applied,
  );

const PAY_ID = '700100200300';
const T1 = '2026-12-26T01:00:00.000Z';
const T2 = '2026-12-26T02:00:00.000Z';

const firstPayment = await recordPayment([PAY_ID, 'approved', 1500.5, 'accredited', 'ARS', evA1, false, T1]);
const storedPayment = (
  await rows(
    `select mp_payment_id, event_id, status, status_detail, amount::text as amount, currency,
            live_mode, mp_last_updated
       from private.payments where mp_payment_id = $1`,
    [PAY_ID],
  )
)[0];
ok(firstPayment === true, 'HITO 72: a new payment is stored (applied = true)');
ok(
  storedPayment?.status === 'approved' &&
    storedPayment.amount === '1500.50' &&
    storedPayment.currency === 'ARS' &&
    storedPayment.live_mode === false,
  `HITO 72: the payment keeps amount/currency/status (got ${JSON.stringify(storedPayment)})`,
);
ok(
  storedPayment?.event_id === evA1,
  'HITO 72: external_reference pointing at an existing event links it',
);
ok(
  new Date(storedPayment?.mp_last_updated).toISOString() === T1,
  'HITO 72: the stored timestamp is the one Mercado Pago sent',
);

const olderNotice = await recordPayment([PAY_ID, 'pending', 1500.5, null, 'ARS', evA1, false, '2026-12-25T00:00:00.000Z']);
const afterOlder = (
  await rows(`select status from private.payments where mp_payment_id = $1`, [PAY_ID])
)[0];
ok(
  olderNotice === false && afterOlder.status === 'approved',
  'HITO 72: an older notification never downgrades a stored payment',
);

// Mismo timestamp: se acepta el avance a un estado final, no el retroceso.
await recordPayment(['700100200301', 'pending', 100, null, 'ARS', null, false, T2]);
const upgradeSameTs = await recordPayment(['700100200301', 'approved', 100, null, 'ARS', null, false, T2]);
const downgradeSameTs = await recordPayment(['700100200301', 'pending', 100, null, 'ARS', null, false, T2]);
const sameTsRow = (
  await rows(`select status from private.payments where mp_payment_id = '700100200301'`)
)[0];
ok(
  upgradeSameTs === true && sameTsRow.status === 'approved',
  'HITO 72: same-second pending -> approved is applied (it used to be lost)',
);
ok(
  downgradeSameTs === false && sameTsRow.status === 'approved',
  'HITO 72: same-second approved -> pending is ignored',
);

const foreignRef = await recordPayment([
  PAY_ID,
  'approved',
  1500.5,
  'accredited',
  'ARS',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  false,
  T2,
]);
const afterForeignRef = (
  await rows(`select event_id, external_reference from private.payments where mp_payment_id = $1`, [PAY_ID])
)[0];
ok(foreignRef === true, 'HITO 72: an update with newer information is applied');
ok(
  afterForeignRef.event_id === evA1,
  'HITO 72: an unresolvable external_reference never wipes the existing event link',
);

const unknownRef = await recordPayment(['700100200302', 'pending', 10, null, 'ARS', 'no-es-un-uuid', false, T1]);
const unknownRefRow = (
  await rows(`select event_id, external_reference from private.payments where mp_payment_id = '700100200302'`)
)[0];
ok(
  unknownRef === true && unknownRefRow.event_id === null && unknownRefRow.external_reference === 'no-es-un-uuid',
  'HITO 72: a non-uuid external_reference is stored but never invents an event',
);

const invalidStatus = await as('service_role', null, async () => {
  try {
    await rows(`select public.record_payment($1,$2,$3)`, ['700100200303', 'aprobado', 10]);
    return 'no-error';
  } catch (e) {
    return e?.code ?? 'unknown';
  }
});
ok(
  invalidStatus === '22023',
  `HITO 72: a status outside the closed vocabulary is rejected (got ${invalidStatus})`,
);

const invalidAmount = await as('service_role', null, async () => {
  try {
    await rows(`select public.record_payment($1,$2,$3)`, ['700100200304', 'approved', -5]);
    return 'no-error';
  } catch (e) {
    return e?.code ?? 'unknown';
  }
});
ok(
  invalidAmount === '22023',
  `HITO 72: a negative amount is rejected (got ${invalidAmount})`,
);

await denied(
  () =>
    as('authenticated', A, () =>
      rows(`select public.record_payment($1,$2,$3)`, ['700100200305', 'approved', 10]),
    ),
  'HITO 72: authenticated cannot execute record_payment',
);
await denied(
  () =>
    as('anon', null, () =>
      rows(`select public.record_payment($1,$2,$3)`, ['700100200306', 'approved', 10]),
    ),
  'HITO 72: anon cannot execute record_payment',
);
await denied(
  () => as('authenticated', A, () => rows(`select public.release_webhook_delivery($1)`, ['rid-h72-x'])),
  'HITO 72: authenticated cannot execute release_webhook_delivery',
);
// HITO 73: con la vista publicada, `authenticated` tiene SELECT sobre la tabla
// base (lo exige la vista security_invoker) pero la RLS lo acota a sus eventos:
// ve su pago y no el pago sin evento enlazado.
const authLedger = await as('authenticated', A, () =>
  rows(`select mp_payment_id from private.payments order by mp_payment_id`),
);
ok(
  authLedger.length === 1 && authLedger[0].mp_payment_id === PAY_ID,
  `HITO 73: authenticated only sees its own payments in the private ledger (got ${authLedger
    .map((r) => r.mp_payment_id)
    .join(',')})`,
);
await noAccess(
  () => as('anon', null, () => rows(`select mp_payment_id from private.payments`)),
  'HITO 72: private.payments is not readable by anon',
);

// La marca de entrega se puede liberar: sin esto el reintento de Mercado Pago
// con el mismo x-request-id se acusaba como duplicado y el pago no se procesaba.
const claimed = await as('service_role', null, async () =>
  (await rows(`select public.record_webhook_delivery($1) as is_new`, ['rid-h72-1']))[0].is_new,
);
await as('service_role', null, () => rows(`select public.release_webhook_delivery($1)`, ['rid-h72-1']));
const reclaimed = await as('service_role', null, async () =>
  (await rows(`select public.record_webhook_delivery($1) as is_new`, ['rid-h72-1']))[0].is_new,
);
ok(
  claimed === true && reclaimed === true,
  'HITO 72: releasing a delivery lets the same request-id be processed again',
);

// ==========================================================================
// HITO 73: el dueño lee los pagos de su evento (vista public.payments, 0026)
// ==========================================================================
// La tabla sigue en `private` (una sola fuente de verdad) y se publica una
// vista `security_invoker`: la RLS de la tabla base decide las filas. Se
// verifican privilegios, columnas expuestas y aislamiento real entre A y B.
const PAY_B = '700100200310';
await recordPayment([PAY_B, 'pending', 250, null, 'ARS', evB1, true, T2]);

const viewPrivs = (
  await rows(
    `select
       has_table_privilege('authenticated', 'public.payments', 'SELECT') as auth_sel,
       has_table_privilege('authenticated', 'public.payments', 'INSERT') as auth_ins,
       has_table_privilege('authenticated', 'public.payments', 'UPDATE') as auth_upd,
       has_table_privilege('authenticated', 'public.payments', 'DELETE') as auth_del,
       has_table_privilege('anon', 'public.payments', 'SELECT') as anon_sel`,
  )
)[0];
ok(
  viewPrivs.auth_sel === true &&
    viewPrivs.auth_ins === false &&
    viewPrivs.auth_upd === false &&
    viewPrivs.auth_del === false,
  'HITO 73: authenticated has SELECT and no write privilege on public.payments',
);
ok(viewPrivs.anon_sel === false, 'HITO 73: anon has no privilege on public.payments');

const viewColumns = (
  await rows(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'payments'
      order by ordinal_position`,
  )
).map((r) => r.column_name);
ok(
  viewColumns.join(',') ===
    'id,event_id,status,status_detail,amount,currency,mp_last_updated,received_at,updated_at',
  `HITO 73: the view exposes only the app columns (got ${viewColumns.join(',')})`,
);

const viewOptions = (
  await rows(
    `select c.reloptions from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = 'payments'`,
  )
)[0]?.reloptions ?? [];
ok(
  viewOptions.includes('security_invoker=true'),
  `HITO 73: the view runs with the caller's privileges (got ${viewOptions.join(',')})`,
);

const payPolicy = await rows(
  `select cmd from pg_policies
    where schemaname = 'private' and tablename = 'payments' and policyname = 'payments_owner_select'`,
);
ok(
  payPolicy.length === 1 && payPolicy[0].cmd === 'SELECT',
  'HITO 73: the ledger has exactly one owner-only SELECT policy',
);

const viewA = await as('authenticated', A, () =>
  rows(`select id, event_id from public.payments order by id`),
);
ok(
  viewA.length === 1 && viewA[0].id === PAY_ID && viewA[0].event_id === evA1,
  `HITO 73: owner A sees only its own payment (got ${viewA.map((r) => r.id).join(',')})`,
);
ok(
  !viewA.some((r) => r.id === PAY_B) && !viewA.some((r) => r.id === '700100200302'),
  'HITO 73: A sees neither B\'s payment nor the payment with no event',
);

const viewB = await as('authenticated', B, () => rows(`select id from public.payments`));
ok(
  viewB.length === 1 && viewB[0].id === PAY_B,
  `HITO 73: owner B sees only its own payment (got ${viewB.map((r) => r.id).join(',')})`,
);

const crossView = await as('authenticated', A, () =>
  rows(`select id from public.payments where id = $1`, [PAY_B]),
);
ok(crossView.length === 0, "HITO 73: A cannot read B's payment by id");

await denied(
  () =>
    as('authenticated', A, () =>
      rows(`update public.payments set status = 'approved' where id = $1`, [PAY_ID]),
    ),
  'HITO 73: authenticated cannot update payments',
);
await denied(
  () =>
    as('authenticated', A, () =>
      rows(
        `insert into public.payments
           (id, event_id, status, amount, mp_last_updated, received_at, updated_at)
         values ('999', $1, 'approved', 1, now(), now(), now())`,
        [evA1],
      ),
    ),
  'HITO 73: authenticated cannot insert payments',
);
await denied(
  () => as('authenticated', A, () => rows(`delete from public.payments where id = $1`, [PAY_ID])),
  'HITO 73: authenticated cannot delete payments',
);
await denied(
  () => as('anon', null, () => rows(`select id from public.payments`)),
  'HITO 73: anon cannot read the payments view',
);

// ==========================================================================
// HITO 83: el cursor del barrido de conciliación es sólo del backend (0027)
// ==========================================================================
// La tabla vive en `private` y las dos RPC son `security definer` ejecutables
// sólo por service_role. Un cliente no puede leer ni mover el cursor; el
// backend ya comprobó la pertenencia del evento antes de tocarlo.
const cursorPrivs = (
  await db.query(
    `select
       has_function_privilege('anon', 'public.payment_reconcile_cursor(uuid)', 'EXECUTE') as anon_get,
       has_function_privilege('authenticated', 'public.payment_reconcile_cursor(uuid)', 'EXECUTE') as auth_get,
       has_function_privilege('service_role', 'public.payment_reconcile_cursor(uuid)', 'EXECUTE') as svc_get,
       has_function_privilege('anon', 'public.set_payment_reconcile_cursor(uuid,integer,integer)', 'EXECUTE') as anon_set,
       has_function_privilege('authenticated', 'public.set_payment_reconcile_cursor(uuid,integer,integer)', 'EXECUTE') as auth_set,
       has_function_privilege('service_role', 'public.set_payment_reconcile_cursor(uuid,integer,integer)', 'EXECUTE') as svc_set,
       has_table_privilege('authenticated', 'private.payment_reconcile_cursors', 'SELECT') as auth_tbl,
       has_table_privilege('anon', 'private.payment_reconcile_cursors', 'SELECT') as anon_tbl`,
  )
).rows[0];
ok(
  cursorPrivs.anon_get === false &&
    cursorPrivs.auth_get === false &&
    cursorPrivs.svc_get === true &&
    cursorPrivs.anon_set === false &&
    cursorPrivs.auth_set === false &&
    cursorPrivs.svc_set === true,
  'HITO 83: the reconcile cursor RPCs are service_role-only',
);
ok(
  cursorPrivs.auth_tbl === false && cursorPrivs.anon_tbl === false,
  'HITO 83: clients have no privilege on the cursor table',
);

await denied(
  () => as('authenticated', A, () => rows(`select public.payment_reconcile_cursor($1)`, [evA1])),
  'HITO 83: authenticated cannot read the reconcile cursor',
);
await denied(
  () =>
    as('authenticated', A, () =>
      rows(`select public.set_payment_reconcile_cursor($1, 1000, null)`, [evA1]),
    ),
  'HITO 83: authenticated cannot move the reconcile cursor',
);
await denied(
  () => as('authenticated', A, () => rows(`select * from private.payment_reconcile_cursors`)),
  'HITO 83: authenticated cannot read the cursor table',
);

const cursorStart = await as('service_role', null, async () =>
  (await rows(`select public.payment_reconcile_cursor($1) as off`, [evA1]))[0].off,
);
ok(cursorStart === 0, `HITO 83: an event without cursor starts at 0 (got ${cursorStart})`);

await as('service_role', null, () =>
  rows(`select public.set_payment_reconcile_cursor($1, 1000, 1500)`, [evA1]),
);
const cursorSaved = await as('service_role', null, async () =>
  (await rows(`select public.payment_reconcile_cursor($1) as off`, [evA1]))[0].off,
);
ok(cursorSaved === 1000, `HITO 83: the cursor is persisted per event (got ${cursorSaved})`);

// Otro evento no comparte cursor.
const otherCursor = await as('service_role', null, async () =>
  (await rows(`select public.payment_reconcile_cursor($1) as off`, [evA2]))[0].off,
);
ok(otherCursor === 0, `HITO 83: the cursor is per event (got ${otherCursor})`);

// Terminar el listado reinicia el cursor para que la próxima vuelta vea lo nuevo.
await as('service_role', null, () =>
  rows(`select public.set_payment_reconcile_cursor($1, 0, 1500)`, [evA1]),
);
const cursorReset = await as('service_role', null, async () =>
  (await rows(`select public.payment_reconcile_cursor($1) as off`, [evA1]))[0].off,
);
ok(cursorReset === 0, `HITO 83: finishing the sweep restarts the cursor (got ${cursorReset})`);

await rejectsWith(
  () =>
    as('service_role', null, () =>
      rows(`select public.set_payment_reconcile_cursor($1, -1, null)`, [evA1]),
    ),
  '22023',
  'HITO 83: a negative offset is rejected',
);
await rejectsWith(
  () =>
    as('service_role', null, () =>
      rows(`select public.set_payment_reconcile_cursor($1, 100, null)`, [
        'cccccccc-0000-0000-0000-000000000009',
      ]),
    ),
  '23503',
  'HITO 83: a cursor cannot be created for an unknown event',
);


// ---- HITO 87: borrar un evento cascadea a sus hijos ------------------------
// La cascada vive en un trigger AFTER UPDATE (0028). Se prueba con roles y
// claims reales: el manager no puede borrar la raíz, el dueño sí, y el
// aislamiento entre inquilinos se mantiene.
const childSnapshot = async () =>
  Object.fromEntries(
    (
      await rows(
        `select 'guests' as t, id, is_deleted, last_write_at, last_writer from public.guests where event_id = $1
         union all
         select 'providers', id, is_deleted, last_write_at, last_writer from public.providers where event_id = $1
         union all
         select 'budget_items', id, is_deleted, last_write_at, last_writer from public.budget_items where event_id = $1
         union all
         select 'timeline_nodes', id, is_deleted, last_write_at, last_writer from public.timeline_nodes where event_id = $1`,
        [evA1],
      )
    ).map((r) => [`${r.t}:${r.id}`, r]),
  );

// Tests anteriores ya crearon (y alguno ya borró) hijos de evA1: la cascada
// debe actuar sobre los que están VIVOS y dejar intactos los tombstones.
const before87 = await childSnapshot();
const liveBefore = Object.entries(before87).filter(([, r]) => r.is_deleted === false);
ok(
  liveBefore.length >= 4,
  `HITO 87: evA1 has live children to cascade (got ${liveBefore.length})`,
);

// Un manager no puede borrar la raíz: RLS filtra el UPDATE (0 filas) y no hay cascada.
const managerDelete = await as('authenticated', C, () =>
  rows('update public.events set is_deleted = true where id = $1 returning id', [evA1]),
);
ok(managerDelete.length === 0, 'HITO 87: a manager cannot soft-delete the root event');
const stillAlive = (await rows('select is_deleted from public.events where id = $1', [evA1]))[0];
ok(stillAlive?.is_deleted === false, 'HITO 87: the event is still alive after the manager attempt');
const afterManager = await childSnapshot();
ok(
  liveBefore.every(([k]) => afterManager[k].is_deleted === false),
  'HITO 87: a blocked delete does not cascade',
);

// El propietario borra el evento: el servidor cascadea a las cuatro tablas.
const ownerDelete = await as('authenticated', A, () =>
  rows('update public.events set is_deleted = true where id = $1 returning id', [evA1]),
);
ok(ownerDelete.length === 1, 'HITO 87: the owner can soft-delete the event');

const afterOwner = await childSnapshot();
ok(
  Object.values(afterOwner).every((r) => r.is_deleted === true),
  `HITO 87: every child becomes a tombstone (got ${JSON.stringify(
    Object.values(afterOwner).map((r) => r.is_deleted),
  )})`,
);
ok(
  liveBefore.every(([k]) => afterOwner[k].last_writer === 'owner:event-delete'),
  'HITO 87: the cascade is attributed to owner:event-delete',
);
ok(
  liveBefore.every(
    ([k, r]) =>
      new Date(afterOwner[k].last_write_at).getTime() > new Date(r.last_write_at).getTime(),
  ),
  'HITO 87: the cascade clock is strictly greater (LWW cannot resurrect)',
);

// Idempotente: repetir no vuelve a mover el reloj de los hijos.
await as('authenticated', A, () =>
  rows('update public.events set is_deleted = true where id = $1 returning id', [evA1]),
);
const afterAgain = await childSnapshot();
ok(
  Object.keys(afterOwner).every(
    (k) =>
      new Date(afterAgain[k].last_write_at).getTime() ===
      new Date(afterOwner[k].last_write_at).getTime(),
  ),
  'HITO 87: re-deleting does not bump the children clock',
);

// Aislamiento: el otro inquilino no se toca y sigue leyendo lo suyo.
const bGuest = await as('authenticated', B, () =>
  rows('select is_deleted from public.guests where id = $1', [gB1]),
);
ok(
  bGuest.length === 1 && bGuest[0].is_deleted === false,
  'HITO 87: the cascade does not cross tenants',
);
const bEvent = await as('authenticated', B, () =>
  rows('select is_deleted from public.events where id = $1', [evB1]),
);
ok(bEvent[0]?.is_deleted === false, 'HITO 87: the other tenant event is untouched');
const aOther = await as('authenticated', A, () =>
  rows('select is_deleted from public.events where id = $1', [evA2]),
);
ok(aOther[0]?.is_deleted === false, 'HITO 87: the owner other event is untouched');

// El trigger corre también para service_role (backend), no solo para el cliente.
await as('service_role', null, () =>
  rows('update public.events set is_deleted = true where id = $1', [evB1]),
);
const bGuestAfter = (
  await rows('select is_deleted, last_writer from public.guests where id = $1', [gB1])
)[0];
ok(
  bGuestAfter?.is_deleted === true && bGuestAfter.last_writer === 'owner:event-delete',
  'HITO 87: service_role deletes cascade too',
);

// ---- HITO 88: la papelera restaura el evento y sus hijos -------------------
// `restore_event` es INVOKER (RLS de UPDATE decide) y la cascada inversa es un
// trigger AFTER UPDATE sobre `events`. Se prueba con roles y claims reales:
// un colaborador lee la papelera pero no restaura; el dueño sí; un invitado
// borrado a mano no revive con el evento.
const evA3 = randomUUID();
const gA3Manual = randomUUID();
const gA3Cascade = randomUUID();
const pA3 = randomUUID();
const bA3 = randomUUID();
const tA3 = randomUUID();

await db.query(
  `insert into public.events (id, owner_id, name, event_date) values ($1, $2, 'A3', now())`,
  [evA3, A],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug) values
     ($1, $3, 'G manual', 'slug-a3-manual'), ($2, $3, 'G cascade', 'slug-a3-cascade')`,
  [gA3Manual, gA3Cascade, evA3],
);
await db.query(
  `insert into public.providers (id, event_id, category, name, qr_token) values ($1, $2, 'catering', 'P A3', 'qr-a3')`,
  [pA3, evA3],
);
await db.query(
  `insert into public.budget_items (id, event_id, concept, amount) values ($1, $2, 'B A3', 10)`,
  [bA3, evA3],
);
await db.query(
  `insert into public.timeline_nodes (id, event_id, title, starts_at, ends_at) values ($1, $2, 'T A3', now(), now() + interval '1 hour')`,
  [tA3, evA3],
);
// C (manager) colabora en evA3: puede escribir los hijos, no la raíz.
await db.query(
  `insert into public.event_members (event_id, user_id, role) values ($1, $2, 'manager')`,
  [evA3, C],
);

// El dueño borra A MANO un invitado antes de borrar el evento: esa decisión no
// la tomó la cascada, así que restaurar el evento no debe revivirla.
const manualDelete = (
  await as('authenticated', A, () =>
    rows(
      `update public.guests
          set is_deleted = true,
              last_write_at = clock_timestamp(),
              last_writer = $1
        where id = $2
        returning last_write_at`,
      [A, gA3Manual],
    ),
  )
)[0];
ok(manualDelete !== undefined, 'HITO 88: the owner can delete one guest by hand');

const cascadeDelete = (
  await as('authenticated', A, () =>
    rows(
      `update public.events
          set is_deleted = true,
              last_write_at = clock_timestamp(),
              last_writer = $1
        where id = $2
        returning last_write_at`,
      [A, evA3],
    ),
  )
)[0];
ok(cascadeDelete !== undefined, 'HITO 88: the owner soft-deletes the event');

const cascadeState = Object.fromEntries(
  (
    await rows(
      `select 'guests' as t, id, is_deleted, last_write_at, last_writer from public.guests where event_id = $1
       union all
       select 'providers', id, is_deleted, last_write_at, last_writer from public.providers where event_id = $1
       union all
       select 'budget_items', id, is_deleted, last_write_at, last_writer from public.budget_items where event_id = $1
       union all
       select 'timeline_nodes', id, is_deleted, last_write_at, last_writer from public.timeline_nodes where event_id = $1`,
      [evA3],
    )
  ).map((r) => [`${r.t}:${r.id}`, r]),
);
ok(
  Object.values(cascadeState).every((r) => r.is_deleted === true),
  'HITO 88: the delete cascade reached every child',
);

// La papelera: el dueño lista su tombstone, el otro inquilino no lo ve.
const trashA = await as('authenticated', A, () =>
  rows('select id from public.events where is_deleted = true'),
);
ok(
  trashA.some((r) => r.id === evA3),
  'HITO 88: the owner sees the deleted event in the trash',
);
const trashB = await as('authenticated', B, () =>
  rows('select id from public.events where is_deleted = true'),
);
ok(
  !trashB.some((r) => r.id === evA3),
  "HITO 88: another tenant's trash does not list it",
);
await rejects(
  () => as('anon', null, () => rows('select id from public.events where is_deleted = true')),
  'HITO 88: anon cannot read the trash (no anon policy on events)',
);

// Un colaborador puede ver el evento compartido (lectura), pero restaurar es
// del dueño: la RPC corre como INVOKER y el RLS de UPDATE filtra a 0 filas.
const managerRestore = await as('authenticated', C, () =>
  rows('select public.restore_event($1) as n', [evA3]),
);
ok(
  Number(managerRestore[0]?.n) === 0,
  'HITO 88: a manager cannot restore the root event (0 rows, not an error)',
);
const stillDeleted = (await rows('select is_deleted from public.events where id = $1', [evA3]))[0];
ok(stillDeleted?.is_deleted === true, 'HITO 88: the event is still deleted after the manager attempt');

// anon no tiene privilegio de ejecución (ni de llegada): 42501, no 0 filas.
await denied(
  () => as('anon', null, () => rows('select public.restore_event($1) as n', [evA3])),
  'HITO 88: anon cannot execute restore_event',
);

// El dueño restaura: 1 fila, y la cascada inversa revive a los hijos cacheados.
const ownerRestore = await as('authenticated', A, () =>
  rows('select public.restore_event($1) as n', [evA3]),
);
ok(Number(ownerRestore[0]?.n) === 1, 'HITO 88: the owner restores the event');

const restoredEvent = (
  await rows('select is_deleted, last_write_at, last_writer from public.events where id = $1', [evA3])
)[0];
ok(restoredEvent?.is_deleted === false, 'HITO 88: the restored event is alive again');
ok(
  restoredEvent?.last_writer === 'owner:event-restore',
  "HITO 88: the restoration is attributed to owner:event-restore",
);
ok(
  new Date(restoredEvent.last_write_at).getTime() > new Date(cascadeDelete.last_write_at).getTime(),
  'HITO 88: the restoration clock beats the tombstone (LWW cannot re-delete it)',
);

const restoredChildren = Object.fromEntries(
  (
    await rows(
      `select 'guests' as t, id, is_deleted, last_write_at, last_writer from public.guests where event_id = $1
       union all
       select 'providers', id, is_deleted, last_write_at, last_writer from public.providers where event_id = $1
       union all
       select 'budget_items', id, is_deleted, last_write_at, last_writer from public.budget_items where event_id = $1
       union all
       select 'timeline_nodes', id, is_deleted, last_write_at, last_writer from public.timeline_nodes where event_id = $1`,
      [evA3],
    )
  ).map((r) => [`${r.t}:${r.id}`, r]),
);
const cascadeKeys = [`guests:${gA3Cascade}`, `providers:${pA3}`, `budget_items:${bA3}`, `timeline_nodes:${tA3}`];
ok(
  cascadeKeys.every((k) => restoredChildren[k]?.is_deleted === false),
  `HITO 88: the cascaded children come back alive (got ${JSON.stringify(
    cascadeKeys.map((k) => restoredChildren[k]?.is_deleted),
  )})`,
);
ok(
  cascadeKeys.every((k) => restoredChildren[k]?.last_writer === 'owner:event-restore'),
  'HITO 88: restored children are attributed to owner:event-restore',
);
ok(
  cascadeKeys.every(
    (k) =>
      new Date(restoredChildren[k].last_write_at).getTime() >
      new Date(cascadeState[k].last_write_at).getTime(),
  ),
  'HITO 88: restored children clock beats the cascade (a stale push cannot re-delete them)',
);

// El invitado borrado a mano NO revive y conserva su autor.
ok(
  restoredChildren[`guests:${gA3Manual}`]?.is_deleted === true,
  'HITO 88: a manually deleted guest stays deleted',
);
ok(
  restoredChildren[`guests:${gA3Manual}`]?.last_writer === A,
  'HITO 88: the manual delete keeps its own attribution',
);

// LWW: un push con el reloj viejo del tombstone no vuelve a borrar al hijo.
await as('authenticated', A, () =>
  rows(
    `update public.guests
        set is_deleted = true, last_write_at = $1, last_writer = $2
      where id = $3`,
    [cascadeState[`guests:${gA3Cascade}`].last_write_at, A, gA3Cascade],
  ),
);
const afterStalePush = (
  await rows('select is_deleted from public.guests where id = $1', [gA3Cascade])
)[0];
ok(
  afterStalePush?.is_deleted === false,
  'HITO 88: an older tombstone push cannot undo the restoration (0011 LWW)',
);

// Idempotente: restaurar de nuevo no restaura nada ni mueve relojes.
const secondRestore = await as('authenticated', A, () =>
  rows('select public.restore_event($1) as n', [evA3]),
);
ok(Number(secondRestore[0]?.n) === 0, 'HITO 88: restoring a live event is a no-op');
const afterSecond = (
  await rows('select last_write_at from public.events where id = $1', [evA3])
)[0];
ok(
  new Date(afterSecond.last_write_at).getTime() === new Date(restoredEvent.last_write_at).getTime(),
  'HITO 88: a no-op restore does not move the event clock',
);

// No cruza eventos: el evento borrado del mismo dueño sigue borrado.
const otherEvent = (await rows('select is_deleted from public.events where id = $1', [evA1]))[0];
ok(otherEvent?.is_deleted === true, "HITO 88: restoring one event does not revive the owner's other one");

// service_role (backend) también puede restaurar y la cascada corre igual.
await as('service_role', null, () =>
  rows('update public.events set is_deleted = true, last_write_at = clock_timestamp() where id = $1', [evA3]),
);
const svcRestore = await as('service_role', null, () =>
  rows('select public.restore_event($1) as n', [evA3]),
);
ok(Number(svcRestore[0]?.n) === 1, 'HITO 88: service_role restores too');
const svcGuest = (await rows('select is_deleted from public.guests where id = $1', [gA3Cascade]))[0];
ok(svcGuest?.is_deleted === false, 'HITO 88: the restore cascade runs for service_role');

// ---- HITO 89: paginación keyset de la papelera -----------------------------
// El cursor es (updated_at exacto, id) y el orden es `updated_at desc, id desc`.
// Los 5 tombstones se escriben en una sola sentencia, así que `now()` (0006) les
// da el MISMO reloj: sin el desempate por id, la segunda página saltearía filas.
// La papelera de A ya trae tombstones de HITOs anteriores, así que el conjunto
// esperado es la línea base + estos 5.
const baselineTrash = (
  await as('authenticated', A, () =>
    rows('select id from public.events where is_deleted = true'),
  )
).map((row) => row.id);
const pagedEvents = Array.from({ length: 5 }, () => randomUUID());
await db.query(
  `insert into public.events (id, owner_id, name, event_date)
   select unnest($1::uuid[]), $2, 'Paged', now()`,
  [pagedEvents, A],
);
const marked = await as('authenticated', A, () =>
  rows(
    `update public.events set is_deleted = true, last_write_at = clock_timestamp()
      where id = any($1::uuid[])
      returning id, updated_at::text as updated_at`,
    [pagedEvents],
  ),
);
ok(marked.length === 5, 'HITO 89: se marcaron 5 tombstones para paginar');
ok(
  new Set(marked.map((row) => row.updated_at)).size === 1,
  'HITO 89: los 5 tombstones comparten updated_at (empate real para el desempate por id)',
);

// Un tombstone de B con el mismo filtro: no debe aparecer en las páginas de A.
const evBPaged = randomUUID();
await db.query(
  `insert into public.events (id, owner_id, name, event_date) values ($1, $2, 'B Paged', now())`,
  [evBPaged, B],
);
await as('authenticated', B, () =>
  rows(
    `update public.events set is_deleted = true, last_write_at = clock_timestamp()
      where id = $1`,
    [evBPaged],
  ),
);

// Misma condición que emite `trashCursorFilter` (PostgREST `or=lt,and(eq,lt)`).
const fetchTrashPage = (cursor, size = 2) =>
  as('authenticated', A, () =>
    rows(
      `select id, updated_at::text as updated_at
         from public.events
        where is_deleted = true
          and ($1::timestamptz is null
               or updated_at < $1::timestamptz
               or (updated_at = $1::timestamptz and id < $2::uuid))
        order by updated_at desc, id desc
        limit $3`,
      [cursor ? cursor.updatedAt : null, cursor ? cursor.id : null, size],
    ),
  );

let cursor = null;
const pagedIds = [];
let pages = 0;
for (;;) {
  pages += 1;
  if (pages > 10) {
    ok(false, 'HITO 89: el keyset no avanza (posible bucle)');
    break;
  }
  const page = await fetchTrashPage(cursor);
  if (page.length === 0) break;
  pagedIds.push(...page.map((row) => row.id));
  if (page.length < 2) break;
  const last = page[page.length - 1];
  cursor = { updatedAt: last.updated_at, id: last.id };
}

ok(
  sameSet(pagedIds, [...baselineTrash, ...pagedEvents]),
  'HITO 89: el keyset recorre todos los tombstones de A sin perder la línea base',
);
ok(
  pagedIds.length === baselineTrash.length + pagedEvents.length &&
    new Set(pagedIds).size === pagedIds.length,
  'HITO 89: sin filas repetidas ni salteadas',
);
ok(!pagedIds.includes(evBPaged), "HITO 89: la paginación no filtra filas del otro inquilino");

const firstPage = await fetchTrashPage(null);
const secondPage = await fetchTrashPage({
  updatedAt: firstPage[firstPage.length - 1].updated_at,
  id: firstPage[firstPage.length - 1].id,
});
ok(
  firstPage.length === 2 && secondPage.length === 2,
  'HITO 89: cada página respeta el tamaño pedido',
);
ok(
  secondPage.every((row) => !firstPage.some((previous) => previous.id === row.id)),
  'HITO 89: la segunda página no repite la primera (desempate por id con reloj empatado)',
);

// ---- HITO 90: papelera de hijos (restore_child) ---------------------------
// Borrar un invitado/proveedor/ítem/nodo por fila era irreversible: el cliente
// destruye su copia local. `restore_child` es INVOKER, exige que el padre esté
// vivo y visible, y suelta el reloj LWW en el servidor. Se prueba con roles y
// claims reales, nunca como superusuario.
const evChild = randomUUID();
const evChildOther = randomUUID();
const evChildDeleted = randomUUID();
const gChild = randomUUID();
const pChild = randomUUID();
const bChild = randomUUID();
const tChild = randomUUID();
const gOther = randomUUID();
const gDeleted = randomUUID();

await db.query(
  `insert into public.events (id, owner_id, name, event_date) values
     ($1, $2, 'Child', now()), ($3, $2, 'ChildOther', now()), ($4, $2, 'ChildDeleted', now())`,
  [evChild, A, evChildOther, evChildDeleted],
);
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug) values
     ($1, $2, 'Guest child', 'slug-child-1'),
     ($3, $4, 'Guest other', 'slug-child-2'),
     ($5, $6, 'Guest deleted', 'slug-child-3')`,
  [gChild, evChild, gOther, evChildOther, gDeleted, evChildDeleted],
);
await db.query(
  `insert into public.providers (id, event_id, category, name, qr_token) values
     ($1, $2, 'catering', 'Prov child', 'qr-child-1')`,
  [pChild, evChild],
);
await db.query(
  `insert into public.budget_items (id, event_id, concept, amount) values ($1, $2, 'Budget child', 5)`,
  [bChild, evChild],
);
await db.query(
  `insert into public.timeline_nodes (id, event_id, title, starts_at, ends_at) values
     ($1, $2, 'Node child', now(), now() + interval '1 hour')`,
  [tChild, evChild],
);
// C es manager del evento: puede escribir sus hijos (0010).
await db.query(
  `insert into public.event_members (event_id, user_id, role) values ($1, $2, 'manager')`,
  [evChild, C],
);

const deleteChild = (table, id, eventId) =>
  as('authenticated', A, () =>
    rows(
      `update public.${table}
          set is_deleted = true,
              last_write_at = clock_timestamp(),
              last_writer = $1
        where id = $2 and event_id = $3
        returning last_write_at`,
      [A, id, eventId],
    ),
  );

const gChildTombstone = (await deleteChild('guests', gChild, evChild))[0];
ok(gChildTombstone !== undefined, 'HITO 90: the owner deletes a guest by hand');
await deleteChild('providers', pChild, evChild);
await deleteChild('budget_items', bChild, evChild);
await deleteChild('guests', gOther, evChildOther);

const childTrashA = await as('authenticated', A, () =>
  rows(
    `select 'guests' as t, id from public.guests where event_id = $1 and is_deleted
     union all
     select 'providers', id from public.providers where event_id = $1 and is_deleted
     union all
     select 'budget_items', id from public.budget_items where event_id = $1 and is_deleted
     union all
     select 'timeline_nodes', id from public.timeline_nodes where event_id = $1 and is_deleted`,
    [evChild],
  ),
);
ok(
  sameSet(childTrashA.map((r) => `${r.t}:${r.id}`), [
    `guests:${gChild}`,
    `providers:${pChild}`,
    `budget_items:${bChild}`,
  ]),
  'HITO 90: the owner lists exactly the deleted children of that event',
);
const childTrashB = await as('authenticated', B, () =>
  rows(`select id from public.guests where event_id = $1 and is_deleted`, [evChild]),
);
ok(childTrashB.length === 0, "HITO 90: another tenant's child trash is empty");
await rejects(
  () => as('anon', null, () => rows('select id from public.guests where is_deleted')),
  'HITO 90: anon cannot read deleted children (no anon policy)',
);

// B no ve el evento, así que el guard del padre devuelve 0 (no un error) y la
// fila sigue borrada.
const crossRestore = await as('authenticated', B, () =>
  rows(`select public.restore_child($1, 'guests', $2) as n`, [evChild, gChild]),
);
ok(Number(crossRestore[0]?.n) === 0, 'HITO 90: another tenant restores 0 rows');
ok(
  (await rows('select is_deleted from public.guests where id = $1', [gChild]))[0]?.is_deleted === true,
  'HITO 90: the cross-tenant attempt left the row deleted',
);

// D es staff de OTRO evento: 0 filas, tampoco error.
const staffRestore = await as('authenticated', D, () =>
  rows(`select public.restore_child($1, 'budget_items', $2) as n`, [evChild, bChild]),
);
ok(Number(staffRestore[0]?.n) === 0, 'HITO 90: a staff member of another event restores 0 rows');

await denied(
  () => as('anon', null, () => rows(`select public.restore_child($1, 'guests', $2) as n`, [evChild, gChild])),
  'HITO 90: anon cannot execute restore_child',
);

// Lista blanca: una tabla fuera de ella es un error de programación (22023),
// no un 0 silencioso ni SQL dinámico a partir de texto libre.
await rejectsWith(
  () => as('authenticated', A, () => rows(`select public.restore_child($1, 'events', $2) as n`, [evChild, gChild])),
  '22023',
  'HITO 90: an unsupported table is rejected (22023)',
);
await rejectsWith(
  () => as('authenticated', A, () => rows(`select public.restore_child($1, 'guests; drop table guests', $2) as n`, [evChild, gChild])),
  '22023',
  'HITO 90: table injection never reaches dynamic SQL',
);

// Un hijo de OTRO evento no coincide con `event_id = p_event_id`: 0 filas.
const childMismatch = await as('authenticated', A, () =>
  rows(`select public.restore_child($1, 'guests', $2) as n`, [evChild, gOther]),
);
ok(Number(childMismatch[0]?.n) === 0, 'HITO 90: a child of another event is not restored through this event');
ok(
  (await rows('select is_deleted from public.guests where id = $1', [gOther]))[0]?.is_deleted === true,
  'HITO 90: the mismatched child is still deleted',
);

// El dueño restaura su invitado: 1 fila, reloj del servidor por encima del
// tombstone (0011 acepta la resurrección) y autoría explícita.
const ownRestore = await as('authenticated', A, () =>
  rows(`select public.restore_child($1, 'guests', $2) as n`, [evChild, gChild]),
);
ok(Number(ownRestore[0]?.n) === 1, 'HITO 90: the owner restores the guest');
const restoredGuest = (
  await rows('select is_deleted, last_write_at, last_writer from public.guests where id = $1', [gChild])
)[0];
ok(restoredGuest?.is_deleted === false, 'HITO 90: the guest is alive again');
ok(
  restoredGuest?.last_writer === 'client:child-restore',
  'HITO 90: the restoration is attributed to client:child-restore',
);
ok(
  new Date(restoredGuest.last_write_at).getTime() > new Date(gChildTombstone.last_write_at).getTime(),
  'HITO 90: the restoration clock beats the tombstone (LWW cannot re-delete it)',
);
const again = await as('authenticated', A, () =>
  rows(`select public.restore_child($1, 'guests', $2) as n`, [evChild, gChild]),
);
ok(Number(again[0]?.n) === 0, 'HITO 90: restoring an already-live row is 0 rows');

// C (manager) puede restaurar porque 0010 ya le permite escribir los hijos.
const managerChildRestore = await as('authenticated', C, () =>
  rows(`select public.restore_child($1, 'providers', $2) as n`, [evChild, pChild]),
);
ok(Number(managerChildRestore[0]?.n) === 1, 'HITO 90: a manager restores a child of the shared event');

// Un hijo dentro de un evento BORRADO no se restaura por separado: la cascada
// inversa de 0029 es la que decide. Se deja el evento borrado y se comprueba.
await as('authenticated', A, () =>
  rows(
    `update public.events
        set is_deleted = true, last_write_at = clock_timestamp(), last_writer = $1
      where id = $2`,
    [A, evChildDeleted],
  ),
);
const orphanRestore = await as('authenticated', A, () =>
  rows(`select public.restore_child($1, 'guests', $2) as n`, [evChildDeleted, gDeleted]),
);
ok(Number(orphanRestore[0]?.n) === 0, 'HITO 90: a child of a deleted event is not restored alone');
ok(
  (await rows('select is_deleted from public.guests where id = $1', [gDeleted]))[0]?.is_deleted === true,
  'HITO 90: the child of the deleted event stayed deleted',
);

// ---- HITO 91: la papelera de hijos pagina por keyset ----------------------
// La UI carga 50 tombstones por tabla; con más, el keyset
// `updated_at < t OR (updated_at = t AND id < i)` tiene que devolver cada fila
// exactamente una vez. El caso que rompe un cursor sólo por fecha es el empate
// de reloj: aquí las 5 filas nacen en una sola sentencia y comparten `now()`.
const keysetIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
await db.query(
  `insert into public.guests (id, event_id, full_name, invite_slug, is_deleted) values
     ($1, $6, 'Keyset 1', 'slug-keyset-1', true),
     ($2, $6, 'Keyset 2', 'slug-keyset-2', true),
     ($3, $6, 'Keyset 3', 'slug-keyset-3', true),
     ($4, $6, 'Keyset 4', 'slug-keyset-4', true),
     ($5, $6, 'Keyset 5', 'slug-keyset-5', true)`,
  [...keysetIds, evChild],
);

// Consulta equivalente al `.or()` que emite el cliente en PostgREST.
const childPage = (role, user, after) =>
  as(role, user, () =>
    rows(
      `select id, updated_at::text as at
         from public.guests
        where event_id = $1
          and is_deleted
          and ($2::timestamptz is null
               or updated_at < $2::timestamptz
               or (updated_at = $2::timestamptz and id < $3::uuid))
        order by updated_at desc, id desc
        limit $4`,
      [evChild, after?.at ?? null, after?.id ?? null, 2],
    ),
  );

const pageSizes = [];
const sweptIds = [];
let pageCursor = null;
for (let page = 0; page < 4; page += 1) {
  const batch = await childPage('authenticated', A, pageCursor);
  pageSizes.push(batch.length);
  sweptIds.push(...batch.map((r) => r.id));
  if (batch.length < 2) break;
  const last = batch[batch.length - 1];
  pageCursor = { at: last.at, id: last.id };
}
ok(
  pageSizes.join(',') === '2,2,1',
  `HITO 91: a tied clock still pages 2,2,1 (got ${pageSizes.join(',')})`,
);
ok(
  new Set(sweptIds).size === 5 && sameSet(sweptIds, keysetIds),
  'HITO 91: the keyset sweep returns each tombstone exactly once (no gaps, no repeats)',
);
ok(
  (await childPage('authenticated', B, null)).length === 0,
  "HITO 91: the paginated query is RLS-scoped; another tenant's page is empty",
);

// Restaurar entre páginas no desplaza el cursor: la fila restaurada sale del
// resultado y las que quedan siguen alcanzables.
const keysetPage1 = await childPage('authenticated', A, null);
const keysetPage2 = await childPage('authenticated', A, {
  at: keysetPage1[1].at,
  id: keysetPage1[1].id,
});
const resurrected = keysetPage2[0]?.id;
const restoredBetweenPages = await as('authenticated', A, () =>
  rows(`select public.restore_child($1, 'guests', $2) as n`, [evChild, resurrected]),
);
ok(Number(restoredBetweenPages[0]?.n) === 1, 'HITO 91: a tombstone is restored between pages');

const afterRestore = [];
let cursorAfterRestore = null;
for (let page = 0; page < 4; page += 1) {
  const batch = await childPage('authenticated', A, cursorAfterRestore);
  afterRestore.push(...batch.map((r) => r.id));
  if (batch.length < 2) break;
  const last = batch[batch.length - 1];
  cursorAfterRestore = { at: last.at, id: last.id };
}
ok(
  !afterRestore.includes(resurrected),
  'HITO 91: the restored tombstone disappears from later pages',
);
ok(
  new Set(afterRestore).size === 4 && sameSet(afterRestore, keysetIds.filter((id) => id !== resurrected)),
  'HITO 91: the remaining 4 tombstones are still reachable after a mid-sweep restore',
);

} catch (e) {
  aborted = e;
  // Sólo los marcos del propio suite: la pila de PGlite son cientos de líneas
  // de WASM que no dicen nada.
  const frames = String(e?.stack ?? '')
    .split('\n')
    .filter((line) => line.includes('rls_isolation.mjs'))
    .slice(0, 3);
  console.error(`[rls] unexpected error: ${e?.code ?? ''} ${e?.message ?? e}`.replace(/\s+/g, ' ').trim());
  if (frames.length > 0) console.error(frames.join('\n'));
}

ok(
  aborted === null,
  `HITO 107: the behaviour stage reached its end without an unexpected error (got ${
    aborted ? `${aborted.code ?? ''} ${aborted.message ?? aborted}`.replace(/\s+/g, ' ').trim() : 'none'
  })`,
);

// ==========================================================================
// HITO 106: ninguna política de datos del evento puede quedar permisiva.
//
// El comportamiento no alcanza para detectarlo: con `with check (true)` en el
// UPDATE de `events`, la política SELECT del propietario rechaza la fila nueva
// («new row violates row-level security policy»), así que todas las aserciones
// de aislamiento siguen pasando y la política permisiva queda invisible. Y sin
// `WITH CHECK` PostgreSQL usa la expresión `USING` como check, de modo que
// quitarlo tampoco cambia nada observable. Se inspeccionan las políticas.
//
// Sólo las PERMISSIVE otorgan acceso; una RESTRICTIVE con `using (true)` es
// deliberada y correcta (no puede conceder nada, sólo restar), como
// `providers_dependency_tenant_update` de 0014.
// ==========================================================================
// HITO 107: las guardas también se envuelven. Si el esquema no llegó a aplicarse
// (una migración abortó antes), la consulta a `pg_policies` fallaría y volvería a
// tumbar la corrida justo antes del resumen.
try {

// HITO 107: las dos guardas del HITO 106 son consultas de "no debe haber nada
// malo", así que un esquema sin aplicar (una migración que abortó antes) las
// haría pasar en vacío: cero políticas `true` porque cero políticas. Este
// prechequeo positivo es el que distingue "todo limpio" de "no hay nada".
const guarded = await rows(
  `select c.relname as table_name,
          c.relrowsecurity as rls_enabled,
          (select count(*)::int from pg_policies p
            where p.schemaname = 'public' and p.tablename = c.relname) as policy_count
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in (${dataTables})
    order by 1`,
);
ok(
  guarded.length === 6 && guarded.every((r) => r.rls_enabled && r.policy_count > 0),
  `HITO 107: the 6 event tables have RLS enabled and at least one policy (got ${
    guarded.map((r) => `${r.table_name}:${r.rls_enabled ? 'rls' : 'NO-RLS'}/${r.policy_count}`).join(', ') || 'no tables'
  })`,
);

const loosePolicies = await rows(
  `select tablename || '.' || policyname as name
     from pg_policies
    where schemaname = 'public'
      and tablename in (${dataTables})
      and permissive = 'PERMISSIVE'
      and (qual = 'true' or with_check = 'true')
    order by 1`,
);
ok(
  loosePolicies.length === 0,
  `HITO 106: no permissive policy on event data uses \`true\` as its expression (got ${loosePolicies.map((r) => r.name).join(', ') || 'none'})`,
);

const missingCheck = await rows(
  `select tablename || '.' || policyname as name
     from pg_policies
    where schemaname = 'public'
      and tablename in (${dataTables})
      and permissive = 'PERMISSIVE'
      and cmd in ('INSERT', 'UPDATE', 'ALL')
      and with_check is null
    order by 1`,
);
ok(
  missingCheck.length === 0,
  `HITO 106: every permissive INSERT/UPDATE policy declares WITH CHECK (got ${missingCheck.map((r) => r.name).join(', ') || 'none'})`,
);

} catch (e) {
  ok(
    false,
    `HITO 107: the structural guards could not run (got ${`${e?.code ?? ''} ${e?.message ?? e}`.replace(/\s+/g, ' ').trim()})`,
  );
  console.error(e?.stack ?? '');
}

await db.close();

console.log(`\nRLS isolation: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
