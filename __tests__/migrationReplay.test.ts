// Guarda contra la deriva de migraciones en los runners de test.
//
// Cada runner aplica las migraciones con una lista escrita a mano. Si una
// migración nueva queda fuera de una lista, el test sigue "verde" contra un
// esquema viejo y una función reemplazada más tarde puede quedar revertida en
// silencio (pasó al agregar un `log_row_change()` nuevo). Estos tests son
// estáticos: comparan los archivos de `supabase/migrations` con las listas.

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

const migrations = readdirSync(join(ROOT, 'supabase/migrations'))
  .filter((f) => f.endsWith('.sql'))
  .sort();

const RUNNERS = [
  'scripts/test-rls.sh',
  'supabase/tests/rls_isolation.mjs',
  'supabase/tests/sync_two_users.mjs',
];

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe('cobertura de migraciones en los runners', () => {
  test('las migraciones existen y están numeradas sin huecos', () => {
    expect(migrations.length).toBeGreaterThan(0);
    const numbers = migrations.map((m) => Number(m.slice(0, 4)));
    numbers.forEach((n, i) => {
      if (i > 0) expect(n).toBe(numbers[i - 1] + 1);
    });
  });

  test.each(RUNNERS)('%s aplica todas las migraciones', (file) => {
    const text = read(file);
    const missing = migrations.filter((m) => !text.includes(m));
    expect(missing).toEqual([]);
  });

  test('rls_isolation.mjs replaya desde 0003 (idempotencia real)', () => {
    const text = read('supabase/tests/rls_isolation.mjs');
    const shouldReplay = migrations.filter((m) => m >= '0003');
    const notReplayed = shouldReplay.filter((m) => count(text, m) < 2);
    expect(notReplayed).toEqual([]);
  });

  test('ningún runner referencia una migración inexistente', () => {
    const pattern = /\b00\d{2}_[a-z0-9_]+\.sql\b/g;
    for (const file of RUNNERS) {
      const refs = new Set(read(file).match(pattern) ?? []);
      for (const ref of refs) expect(migrations).toContain(ref);
    }
  });
});
