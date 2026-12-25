import fs from 'fs';
import path from 'path';
import { formatAuditLine, formatAuditTime, shortId } from '../src/audit/format';
import { remoteToLocal, localToRemote, splitRemoteRows, SYNC_TABLES } from '../src/sync/mapping';
import { PULL_ONLY_TABLES, isPullOnlyTable, pushableChanges } from '../src/sync/tableScope';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

const remoteAudit = {
  id: 'a0000000-0000-4000-8000-000000000001',
  event_id: 'e0000000-0000-4000-8000-000000000001',
  actor: 'u0000000-0000-4000-8000-00000000000a',
  action: 'UPDATE',
  entity: 'guests',
  entity_id: 'g0000000-0000-4000-8000-000000000009',
  diff: { old: { rsvp_status: 'pending' }, new: { rsvp_status: 'confirmed' } },
  created_at: '2026-12-22T03:04:05.000Z',
  updated_at: '2026-12-22T03:04:05.000Z',
  // columna que el cliente no conoce: no debe copiarse al espejo local
  internal_note: 'no viajar',
};

describe('bitácora: presentación pura', () => {
  test('formatAuditTime usa fecha local con minutos', () => {
    expect(formatAuditTime(new Date(2026, 11, 22, 3, 4))).toBe('2026-12-22 03:04');
  });

  test('shortId recorta UUID y no inventa ids', () => {
    expect(shortId('u0000000-0000-4000-8000-00000000000a')).toBe('u0000000');
    expect(shortId('corto')).toBe('corto');
    expect(shortId(undefined)).toBe('—');
    expect(shortId(null)).toBe('—');
  });

  test('formatAuditLine junta fecha, actor, acción y entidad', () => {
    const line = formatAuditLine({
      actor: 'u0000000-0000-4000-8000-00000000000a',
      action: 'UPDATE',
      entity: 'guests',
      entityId: 'g0000000-0000-4000-8000-000000000009',
      at: new Date(2026, 11, 22, 3, 4),
    });
    expect(line).toBe('2026-12-22 03:04 · u0000000 · UPDATE guests:g0000000');
  });

  test('formatAuditLine no rompe con filas incompletas', () => {
    expect(formatAuditLine({})).toBe('— · — · ? ?:—');
  });
});

describe('bitácora: mapping remoto -> local', () => {
  test('convierte timestamps a epoch ms y guarda diff como texto JSON', () => {
    const local = remoteToLocal('audit_logs', remoteAudit);
    expect(local.created_at).toBe(Date.parse('2026-12-22T03:04:05.000Z'));
    expect(local.updated_at).toBe(Date.parse('2026-12-22T03:04:05.000Z'));
    expect(typeof local.diff).toBe('string');
    expect(JSON.parse(local.diff as string)).toEqual(remoteAudit.diff);
    expect(local).not.toHaveProperty('internal_note');
  });

  test('localToRemote vuelve a jsonb (contrato simétrico)', () => {
    const local = remoteToLocal('audit_logs', remoteAudit);
    const back = localToRemote('audit_logs', local);
    expect(back.diff).toEqual(remoteAudit.diff);
  });

  test('created_at nulo cae en updated_at: Watermelon exige number', () => {
    const local = remoteToLocal('audit_logs', { ...remoteAudit, created_at: null });
    expect(local.created_at).toBe(local.updated_at);
    expect(Number.isFinite(local.created_at)).toBe(true);
  });

  test('una fila de bitácora viaja como created (no tiene tombstone)', () => {
    const changes = splitRemoteRows('audit_logs', [remoteAudit], new Set());
    expect(changes.created).toHaveLength(1);
    expect(changes.updated).toHaveLength(0);
    expect(changes.deleted).toHaveLength(0);
  });
});

describe('bitácora: alcance pull-only', () => {
  test('audit_logs se trae pero no se empuja', () => {
    expect(PULL_ONLY_TABLES).toContain('audit_logs');
    expect(isPullOnlyTable('audit_logs')).toBe(true);
    expect(isPullOnlyTable('guests')).toBe(false);
  });

  test('toda tabla pull-only está en SYNC_TABLES (si no, el pull la omite)', () => {
    for (const table of PULL_ONLY_TABLES) expect(SYNC_TABLES).toContain(table);
  });

  test('pushableChanges descarta pull-only y tablas desconocidas', () => {
    const changes = {
      guests: { created: [], updated: [], deleted: [] },
      audit_logs: { created: [remoteAudit], updated: [], deleted: [] },
      tabla_fantasma: { created: [], updated: [], deleted: [] },
    };
    const tables = pushableChanges(changes).map(([table]) => table);
    expect(tables).toEqual(['guests']);
  });
});

describe('bitácora: contrato de cableado', () => {
  test('el motor de sync empuja vía pushAllChanges, sin iterar los cambios crudos', () => {
    const engine = read('src/sync/syncEngine.ts');
    const pushAll = read('src/sync/pushAll.ts');
    const pushOrder = read('src/sync/pushOrder.ts');
    // HITO 42: el motor delega el push; el filtro pull-only y el orden
    // padre → hijo viven en pushAll/pushOrder.
    expect(engine).toContain('pushAllChanges(');
    expect(pushAll).toContain('orderedPushableChanges(');
    expect(pushOrder).toContain('pushableChanges(');
    // El push no puede volver a iterar los cambios crudos de Watermelon.
    expect(engine).not.toMatch(/for \(const \[table, set\] of Object\.entries/);
  });

  test('AuditList lee del espejo local, nunca directo a Supabase', () => {
    const src = read('src/audit/AuditList.tsx');
    expect(src).toContain('observeAuditLogs');
    expect(src).not.toMatch(/supabase\s*\.\s*from\(/);
    expect(src).not.toContain("from '../lib/supabase'");
  });

  test('el dashboard live monta la auditoría con el evento real', () => {
    const src = read('app/(organizer)/dashboard.tsx');
    expect(src).toMatch(/<AuditList[^>]*eventId=\{eventId\}/);
  });

  test('la migración 0015 agrega el reloj de pull sin abrir escrituras', () => {
    const sql = read('supabase/migrations/0015_audit_logs_pull.sql');
    expect(sql).toMatch(/add column if not exists updated_at timestamptz/i);
    expect(sql).toMatch(/create index if not exists idx_audit_logs_sync/i);
    expect(sql).not.toMatch(/create policy/i);
    expect(sql).not.toMatch(/grant .* to anon/i);
  });

  test('las suites SQL aplican 0015 (PGlite y PostgreSQL real)', () => {
    for (const file of [
      'supabase/tests/rls_isolation.mjs',
      'supabase/tests/lww_conflict.mjs',
      'supabase/tests/sync_two_users.mjs',
      'scripts/test-rls.sh',
    ]) {
      expect(read(file)).toContain('0015_audit_logs_pull.sql');
    }
  });
});

// HITO 67: la rotación de invite_slug deja una fila `action='ROTATE'`. El
// espejo local (pull) debe conservarla tal cual para que la bitácora la muestre.
describe('bitácora: rotación de enlace (HITO 67)', () => {
  test('formatAuditLine muestra la acción ROTATE', () => {
    const line = formatAuditLine({
      actor: 'u0000000-0000-4000-8000-00000000000a',
      action: 'ROTATE',
      entity: 'guests',
      entityId: 'g0000000-0000-4000-8000-000000000009',
      at: new Date(2026, 11, 22, 3, 4),
    });
    expect(line).toBe('2026-12-22 03:04 · u0000000 · ROTATE guests:g0000000');
  });

  test('el pull conserva action=ROTATE y la marca diff.rotated', () => {
    const local = remoteToLocal('audit_logs', {
      ...remoteAudit,
      action: 'ROTATE',
      diff: { old: {}, new: {}, rotated: ['invite_slug'] },
    });
    expect(local.action).toBe('ROTATE');
    expect(JSON.parse(local.diff as string).rotated).toEqual(['invite_slug']);
  });

  test('la migración 0022 marca la rotación sin exponer el slug', () => {
    const sql = read('supabase/migrations/0022_audit_invite_rotation.sql');
    expect(sql).toMatch(/invite_slug/);
    expect(sql).toMatch(/rotated/);
    expect(sql).toMatch(/then 'ROTATE' else tg_op end/i);
    // La redacción de 0016 se conserva: la rotación no reabre la capability.
    expect(sql).toMatch(/redact_audit_row/);
  });

  test('las suites SQL aplican 0022 (PGlite y PostgreSQL real)', () => {
    for (const file of [
      'supabase/tests/rls_isolation.mjs',
      'scripts/test-rls.sh',
    ]) {
      expect(read(file)).toContain('0022_audit_invite_rotation.sql');
    }
  });
});
