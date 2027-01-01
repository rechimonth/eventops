// Pull keyset semantics (HITO 108).
//
// The pull pages with a keyset cursor — `updated_at > t OR (updated_at = t AND
// id > i)` ordered by `(updated_at, id)` — instead of an offset. The pure suite
// (`__tests__/pullPager.test.ts`) proves the request shape and the loop; this
// file proves the PREDICATE against real PostgreSQL (PGlite, WASM), which is
// where the two things that make it correct actually live:
//
//   * a row updated between two pages is re-read (idempotent) instead of being
//     skipped, which is what offset paging does;
//   * the cursor must travel with the server's full microsecond precision: a
//     millisecond-truncated cursor re-reads the boundary row (and a pull that
//     never advances would be a livelock, not a duplicate).
//
// It also documents, as an assertion, that `timestamptz` handed to the driver
// as a parsed Date loses the microseconds: the cursor is always the string.
//
// Usage: node supabase/tests/pull_keyset_pg.mjs   (also part of `test:sync:pg`)

import { PGlite } from '@electric-sql/pglite';

let passed = 0;
let failed = 0;

function ok(condition, name, detail) {
  if (condition) {
    passed += 1;
    console.log(`ok ${passed} - ${name}${detail ? ` (got ${detail})` : ''}`);
  } else {
    failed += 1;
    console.error(`not ok - ${name}${detail ? ` (got ${detail})` : ''}`);
  }
}

const db = new PGlite();

const A = '00000000-0000-0000-0000-00000000000a';
const B = '00000000-0000-0000-0000-00000000000b';
const C = '00000000-0000-0000-0000-00000000000c';
const D = '00000000-0000-0000-0000-00000000000d';
const E = '00000000-0000-0000-0000-00000000000e';

/** `updated_at::text` para que el cursor viaje con microsegundos, no como Date. */
const PAGE_SQL = (where, limit) => `
  select id::text, updated_at::text as updated_at
    from t
   ${where ? `where ${where}` : ''}
   order by updated_at asc, id asc
   limit ${limit}`;

const KEYSET_WHERE = 'updated_at > $1 or (updated_at = $1 and id > $2)';

const page = async (where, limit, args = []) =>
  (await db.query(PAGE_SQL(where, limit), args)).rows;

const lastOf = (rows) => rows[rows.length - 1];

const reset = async () => {
  await db.exec('drop table if exists t');
  await db.exec(`
    create table t (id uuid primary key, updated_at timestamptz not null);
    insert into t values
      ('${A}', '2024-01-01 00:00:01.123456+00'),
      ('${B}', '2024-01-01 00:00:02.500001+00'),
      ('${C}', '2024-01-01 00:00:02.500001+00'),
      ('${D}', '2024-01-01 00:00:03.000000+00'),
      ('${E}', '2024-01-01 00:00:04.999999+00');
  `);
};

const initials = (rows) => rows.map((r) => r.id.slice(-1)).join('');

// --- 1. Dos páginas keyset: ninguna fila se repite ni se salta --------------
await reset();
{
  const first = await page(null, 2);
  const second = await page(KEYSET_WHERE, 10, [lastOf(first).updated_at, lastOf(first).id]);
  ok(initials([...first, ...second]) === 'abcde', 'keyset pages cover every row exactly once', initials([...first, ...second]));
}

// --- 2. Un empate en el borde lo resuelve el desempate por `id` -------------
await reset();
{
  const first = await page(null, 2); // a, b (b y c empatan en updated_at)
  const second = await page(KEYSET_WHERE, 10, [lastOf(first).updated_at, lastOf(first).id]);
  ok(
    initials(second) === 'cde',
    'a tie on updated_at neither skips nor repeats the second row of the tie',
    initials(second),
  );
}

// --- 3. El cursor con microsegundos no vuelve a leer la fila del borde ------
await reset();
{
  const first = await page(null, 2);
  const boundary = lastOf(first); // b, con .500001
  const exact = await page(KEYSET_WHERE, 10, [boundary.updated_at, boundary.id]);
  ok(
    !exact.some((r) => r.id === B),
    'the microsecond-exact cursor does not re-read the boundary row',
    initials(exact),
  );

  // Un cursor truncado a milisegundos SÍ la repite: por eso el cursor no pasa
  // por `Date`/`toISOString` (que perdería los microsegundos).
  const truncated = await page(KEYSET_WHERE, 10, ['2024-01-01T00:00:02.500Z', boundary.id]);
  ok(
    truncated.some((r) => r.id === B),
    'a millisecond-truncated cursor re-reads the boundary row (duplicate, never loss)',
    initials(truncated),
  );

  // Y un `timestamptz` que el driver entrega como Date ya viene sin microsegundos.
  const asDate = (await db.query('select updated_at from t where id = $1', [B])).rows[0].updated_at;
  ok(
    asDate instanceof Date && asDate.getUTCMilliseconds() === 500,
    'the driver parses timestamptz into a millisecond Date: the cursor must be the string',
    asDate instanceof Date ? asDate.toISOString() : typeof asDate,
  );
}

// --- 4. El defecto del offset: la fila que se mueve se pierde ---------------
await reset();
{
  const first = await page(null, 2); // a, b (offset 0..1)
  await db.exec(`update t set updated_at = '2024-01-01 00:00:09+00' where id = '${A}'`);
  const all = await page(null, 10); // el orden ya movió `a` al final
  const offsetRows = [...first, ...all.slice(2)]; // segunda página por offset
  ok(
    !initials(offsetRows).includes('c'),
    'offset paging loses the row that shifted behind the page boundary',
    initials(offsetRows),
  );
  ok(all.length === 5, 'the table itself still holds all five rows', String(all.length));
}

// --- 5. Keyset sobrevive a la misma actualización concurrente ---------------
await reset();
{
  const first = await page(null, 2);
  const boundary = lastOf(first);
  await db.exec(`update t set updated_at = '2024-01-01 00:00:09+00' where id = '${A}'`);
  const second = await page(KEYSET_WHERE, 10, [boundary.updated_at, boundary.id]);
  const seen = new Set([...first, ...second].map((r) => r.id.slice(-1)));
  ok(
    ['a', 'b', 'c', 'd', 'e'].every((id) => seen.has(id)),
    'keyset still delivers every row after a concurrent update',
    [...seen].sort().join(''),
  );
}

await db.close();

console.log(`\nPull keyset semantics: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
