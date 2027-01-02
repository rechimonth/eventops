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
// servidor. Con el reloj del cliente adelantado ese UPDATE lo descartaba el
// trigger LWW (0 filas) y el endpoint respondía 404: el RSVP se perdía en
// silencio.
//
// HITO 113: ese descarte ya no puede ocurrir, porque 0034 acota el reloj futuro
// a `now()` y trata un reloj almacenado en el futuro como epoch. El UPDATE
// directo aplica. La función se sigue usando por lo que sólo ella garantiza:
// `last_writer = 'public:rsvp'` y no resucitar invitados/eventos borrados (las
// aserciones de abajo lo cubren).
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
  directUpdate.rows.length === 1,
  'HITO 113: a direct UPDATE with the server clock is no longer discarded (0034)',
);
ok(
  (await guestRow(gR)).rsvp_status === 'declined',
  'HITO 113: the direct UPDATE lands instead of leaving the RSVP pending',
);

const applied = await as('service_role', null, async () => Number((await callRsvp(slug, 'confirmed', 'vegano')).rows[0].n));
const afterRsvp = await guestRow(gR);
ok(applied === 1, 'rsvp_by_slug updates the guest matched by slug');
ok(
  afterRsvp.rsvp_status === 'confirmed' && afterRsvp.last_writer === 'public:rsvp',
  'rsvp_by_slug writes the status and marks last_writer',
);
ok(
  new Date(afterRsvp.last_write_at).getTime() <= Date.now() + 1000,
  '0034: the RSVP clock is stored bounded by the server, never in the future',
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

// ---- HITO 113: el reloj LWW del cliente no puede venir del futuro ----------
// El defecto (verificado antes del arreglo): un dispositivo con la hora
// adelantada escribía `last_write_at` en el futuro y desde ahí TODA escritura
// posterior con la hora correcta se descartaba sin error.
//
// La fila envenenada se siembra con el trigger desactivado porque eso es lo que
// la versión anterior a 0034 dejaba escribir en producción.
const gPoison = randomUUID();
await db.query('alter table public.guests disable trigger trg_guests_lww');
await db.query(
  `insert into public.guests (id, event_id, full_name, last_write_at)
   values ($1, $2, 'envenenada', $3)`,
  [gPoison, evA, FAR_FUTURE],
);
await db.query('alter table public.guests enable trigger trg_guests_lww');

const seeded = (await guestRow(gPoison)).last_write_at;
ok(
  new Date(seeded).getTime() > Date.now(),
  'fixture: la fila envenenada conserva last_write_at 2099 (lo que la versión vieja permitía)',
);

const healed = await as('authenticated', A, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = clock_timestamp() where id = $2 returning id',
    ['curada', gPoison],
  ),
);
ok(
  healed.rows.length === 1,
  '0034: una fila con reloj futuro vuelve a aceptar escrituras (antes: 0 filas, sin error)',
);
const healedRow = await guestRow(gPoison);
ok(healedRow.full_name === 'curada', '0034: la escritura que gana es la nueva, no la envenenada');
ok(
  new Date(healedRow.last_write_at).getTime() <= Date.now() + 1000,
  '0034: el reloj guardado deja de estar en el futuro',
);

// Una fila que nace con reloj futuro: la misma trampa, y antes no había trigger
// de INSERT.
const gBorn = randomUUID();
await as('authenticated', A, () =>
  db.query(
    `insert into public.guests (id, event_id, full_name, last_write_at)
     values ($1, $2, 'nace-futura', $3)`,
    [gBorn, evA, FAR_FUTURE],
  ),
);
const bornClock = (await guestRow(gBorn)).last_write_at;
ok(
  new Date(bornClock).getTime() <= Date.now() + 1000,
  '0034: un INSERT con reloj futuro se guarda acotado al reloj del servidor',
);
const bornEdit = await as('authenticated', A, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = clock_timestamp() where id = $2 returning id',
    ['editable', gBorn],
  ),
);
ok(bornEdit.rows.length === 1, '0034: una fila creada con reloj futuro se puede editar');

// Un UPDATE con reloj futuro se aplica acotado (antes envenenaba la fila).
const futureUpdate = await as('authenticated', A, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = $2 where id = $3 returning id',
    ['futuro', FAR_FUTURE, gBorn],
  ),
);
const futureStored = await guestRow(gBorn);
ok(
  futureUpdate.rows.length === 1 &&
    futureStored.full_name === 'futuro' &&
    new Date(futureStored.last_write_at).getTime() <= Date.now() + 1000,
  '0034: un UPDATE con reloj futuro se aplica acotado, no envenena la fila',
);

// LWW sigue intacto para relojes del pasado: la edición offline vieja pierde.
const backdated = await as('authenticated', A, () =>
  db.query(
    'update public.guests set full_name = $1, last_write_at = $2 where id = $3 returning id',
    ['vieja', BEFORE_T0, gBorn],
  ),
);
ok(
  backdated.rows.length === 0 && (await guestRow(gBorn)).full_name === 'futuro',
  '0034: una edición offline más vieja sigue perdiendo (LWW intacto)',
);

// El trigger (0011) sólo cubría UPDATE; 0034 lo recrea para INSERT + UPDATE.
const coversInsert = await rows(
  `select c.relname
     from pg_trigger tg
     join pg_class c on c.oid = tg.tgrelid
    where not tg.tgisinternal and tg.tgname like 'trg_%_lww' and (tg.tgtype & 4) = 4
    order by c.relname`,
);
ok(
  coversInsert.map((r) => r.relname).join(',') ===
    'budget_items,events,guests,providers,timeline_nodes',
  '0034: el trigger LWW cubre INSERT en las 5 tablas (antes sólo UPDATE)',
);

// HITO 113: el acotado no puede romper el adelanto "+1 ms" que 0028/0029/0030
// usan para que la cascada borre y la restauración reviva dentro de la misma
// transacción. Con `now()` (congelado por transacción) como tope, la
// restauración quedaba empatada con el borrado y el trigger la descartaba:
// `restore_event` no revivía nada (lo detectó `rls:pg`, HITO 88). Por eso el
// tope es `clock_timestamp()`.
// HITO 114: la cota de 0034 (`server_clock`) APLASTABA el adelanto "+1 ms". Si el
// borrado y la restauración caían en el mismo tick del reloj (1 ms en
// PGlite/WASM), los dos quedaban con el MISMO `last_write_at`, el empate contra el
// tombstone lo ganaba el tombstone y `restore_event` no revivía nada: sin error y
// sin fila rechazada. Con una sola pasada el defecto aparecía ~la mitad de las
// veces (medido: 10/20 restauraciones descartadas), así que la aserción se repite
// y exige que TODAS ganen. Desde 0035 la cota es `greatest(server, guardado+1ms)`.
const CASCADE_TRIES = 12;
let cascadeApplied = 0;
for (let i = 0; i < CASCADE_TRIES; i += 1) {
  await db.exec('begin');
  await db.query(
    `update public.guests
        set is_deleted = true,
            last_write_at = greatest(clock_timestamp(), last_write_at + interval '1 millisecond')
      where id = $1`,
    [gBorn],
  );
  const cadreBack = await db.query(
    `update public.guests
        set is_deleted = false,
            last_write_at = greatest(clock_timestamp(), last_write_at + interval '1 millisecond')
      where id = $1
      returning id`,
    [gBorn],
  );
  await db.exec('rollback');
  if (cadreBack.rows.length === 1) cascadeApplied += 1;
}
ok(
  cascadeApplied === CASCADE_TRIES,
  `0035: la restauración gana siempre dentro de la transacción (${cascadeApplied}/${CASCADE_TRIES}; con 0034 era ~mitad)`,
);

// HITO 114: la cota sigue existiendo. Un reloj 2099 no entra: el valor guardado
// queda a lo sumo el paso mínimo (+1 ms) por delante del reloj del SERVIDOR, no
// en el futuro lejano. Se mide dentro de una transacción para que el reloj del
// servidor no avance entre la escritura y la lectura.
const gCap = randomUUID();
await db.exec('begin');
await db.query(
  `insert into public.guests (id, event_id, full_name, last_write_at)
   values ($1, $2, 'cota', clock_timestamp())`,
  [gCap, evA],
);
await db.query('update public.guests set last_write_at = $1 where id = $2', [FAR_FUTURE, gCap]);
const capRow = (
  await db.query(
    'select last_write_at, clock_timestamp() as server_now from public.guests where id = $1',
    [gCap],
  )
).rows[0];
await db.exec('rollback');
const capAheadMs = new Date(capRow.last_write_at).getTime() - new Date(capRow.server_now).getTime();
ok(
  capAheadMs <= 2 && new Date(capRow.last_write_at).getTime() < new Date(FAR_FUTURE).getTime(),
  `0035: la cota acota 2099 al paso mínimo (${capAheadMs} ms por delante del reloj del servidor), no al futuro lejano`,
);

// HITO 113: fila envenenada que sobrevive hasta el replay de abajo, para probar
// que la reparación de la migración (y no otra escritura del test) la cura.
const gRepair = randomUUID();
await db.query('alter table public.providers disable trigger trg_providers_lww');
await db.query(
  `insert into public.providers (id, event_id, category, name, status, qr_token, last_write_at)
   values ($1, $2, 'catering', 'envenenado', 'pending', 'qr-repair', $3)`,
  [gRepair, evA, FAR_FUTURE],
);
await db.query('alter table public.providers enable trigger trg_providers_lww');
ok(
  (await rows('select last_write_at from public.providers where id = $1', [gRepair]))[0].last_write_at
    .getTime() > Date.now(),
  'fixture: proveedor envenenado esperando la reparación de la migración',
);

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
await db.exec(readSql('supabase/migrations/0034_lww_clock_sanity.sql'));
// HITO 114: la cota del reloj LWW conserva el paso "+1 ms" de la cascada.
await db.exec(readSql('supabase/migrations/0035_lww_cap_keeps_cascade_step.sql'));
} catch (error) {
  idempotent = false;
  console.error(error);
}
ok(idempotent, '0011..0017 + 0034..0035 can be applied twice (idempotent)');

// HITO 113: la reparación de 0034 (que corre al replayar la migración) no
// puede dejar ninguna fila con reloj futuro en las 5 tablas sincronizadas.
const future = await rows(`
  select
    (select count(*) from public.events where last_write_at > now())
  + (select count(*) from public.guests where last_write_at > now())
  + (select count(*) from public.providers where last_write_at > now())
  + (select count(*) from public.budget_items where last_write_at > now())
  + (select count(*) from public.timeline_nodes where last_write_at > now()) as n
`);
ok(Number(future[0].n) === 0, '0034: la reparación del replay cura la fila envenenada (no queda reloj futuro)');

await db.close();

console.log(`\nLWW enforcement: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
