// HITO 58: el cliente no borra en físico las entidades del evento.
//
// El contrato tiene dos mitades y las dos se pueden romper sin que ningún test
// de comportamiento lo note:
//   1. servidor: 0017 revoca DELETE (privilegio) y elimina las policies
//      `for delete` de las seis tablas de datos del evento;
//   2. cliente: ningún camino de la app manda un DELETE de esas tablas; la baja
//      viaja como tombstone (`is_deleted = true`).
//
// Estos tests son estáticos a propósito: leen el SQL real y el código real, así
// que un `grant delete` o un `.delete()` nuevo fallan acá aunque la suite de RLS
// no llegue a ejecutarse.

import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

const DATA_TABLES = [
  'events',
  'guests',
  'providers',
  'budget_items',
  'timeline_nodes',
  'audit_logs',
] as const;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.tsx?$/.test(entry) ? [full] : [];
  });
}

const migration = read('supabase/migrations/0017_no_client_hard_deletes.sql');

/** Tablas alcanzadas por cada `revoke delete on table ... ;` de la migración. */
function revokedTables(sql: string): string[] {
  const blocks = [...sql.matchAll(/revoke\s+delete\s+on\s+table([\s\S]*?);/gi)].map((m) => m[1]);
  const names = blocks.flatMap((block) => [...block.matchAll(/public\.(\w+)/g)].map((m) => m[1]));
  return [...new Set(names)].sort();
}

describe('0017 — borrado físico cerrado en el servidor', () => {
  test('revoca DELETE de las seis tablas de datos del evento', () => {
    expect(revokedTables(migration)).toEqual([...DATA_TABLES].sort());
  });

  test('la revocación alcanza a anon y a authenticated', () => {
    const revokeBlocks = migration.match(/revoke\s+delete[\s\S]*?;/gi) ?? [];
    const grantees = revokeBlocks.join(' ').toLowerCase();
    expect(grantees).toContain('from anon');
    expect(grantees).toContain('from authenticated');
    expect(grantees).toContain('from public');
  });

  test('service_role conserva DELETE (purga administrativa del backend)', () => {
    expect(migration).toMatch(/grant\s+all[\s\S]*?to\s+service_role/i);
  });

  test('no vuelve a conceder DELETE a clientes', () => {
    expect(migration).not.toMatch(
      /grant\s+(all|delete)[\s\S]{0,120}?to\s+(anon|authenticated|public)\b/i,
    );
  });

  test('elimina las policies for delete de esas tablas (defensa en profundidad)', () => {
    expect(migration).toMatch(/from\s+pg_policies/i);
    expect(migration).toMatch(/cmd\s*=\s*'DELETE'/);
    expect(migration).toMatch(/drop\s+policy/i);
  });

  test('no revoca el borrado de membresías ni invitaciones (revocan accesos)', () => {
    const revoked = revokedTables(migration);
    expect(revoked).not.toContain('event_members');
    expect(revoked).not.toContain('event_invitations');
  });
});

describe('el cliente no manda DELETE de datos del evento', () => {
  const files = walk(join(ROOT, 'src'));
  const hardDeleteOnData = new RegExp(
    `\\.from\\(\\s*['"\`](${DATA_TABLES.join('|')})['"\`]\\s*\\)\\s*\\.\\s*delete\\s*\\(`,
  );

  test('ningún archivo de src/ borra en físico una entidad del evento', () => {
    const offenders = files
      .map((file) => ({ file, source: readFileSync(file, 'utf8') }))
      .filter(({ source }) => hardDeleteOnData.test(source))
      .map(({ file }) => file.replace(ROOT, '').replace(/^\//, ''));
    expect(offenders).toEqual([]);
  });

  // Plano de control, no datos del evento: quitar un colaborador o revocar una
  // invitación ES un borrado (el acceso desaparece), no un tombstone.
  const CONTROL_TABLES = ['event_members', 'event_invitations'];

  test('el cliente sólo borra en físico tablas de plano de control', () => {
    const deletes = files.flatMap((file) => {
      const rel = file.replace(ROOT, '').replace(/^\//, '');
      const source = readFileSync(file, 'utf8');
      return [...source.matchAll(/\.from\(([^)]*)\)\s*\.\s*delete\s*\(/g)].map((m) => ({
        file: rel,
        source,
        target: m[1].trim().replace(/^['"`]|['"`]$/g, ''),
      }));
    });
    expect(deletes.length).toBeGreaterThan(0);
    for (const { file, source, target } of deletes) {
      // `from(TABLE)` resuelve al const local del módulo.
      const resolved =
        target === 'TABLE'
          ? (source.match(/const TABLE = '([a-z_]+)'/)?.[1] ?? target)
          : target;
      expect({ file, target: resolved }).toMatchObject({
        target: expect.stringMatching(new RegExp(`^(${CONTROL_TABLES.join('|')})$`)),
      });
    }
  });

  test('la baja local es un tombstone, no destroyPermanently', () => {
    const repository = read('src/db/repository.ts');
    expect(repository).toMatch(/markAsDeleted\(\)/);
    // `destroyPermanently` sólo se acepta para filas que nunca llegaron al
    // servidor (`_status === 'created'`); si no, el push no tendría qué propagar.
    const destroyAt = repository.indexOf('destroyPermanently');
    const createdBranch = repository.lastIndexOf("_status === 'created'", destroyAt);
    expect(destroyAt).toBeGreaterThan(-1);
    expect(createdBranch).toBeGreaterThan(-1);
    expect(destroyAt - createdBranch).toBeLessThan(400);
  });

  test('el push y el drenaje de la cola envían is_deleted en vez de DELETE', () => {
    for (const rel of ['src/sync/pushBatch.ts', 'src/sync/retryDrain.ts']) {
      expect(read(rel)).toMatch(/is_deleted:\s*true/);
    }
  });
});
