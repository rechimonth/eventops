// HITO 87: cascada del borrado de un evento — parte pura.
//
// La decisión por fila (`cascadeActionFor`) y la lista de tablas hijas se
// prueban acá sin WatermelonDB; la integración real con la base está en
// `repository.wm.test.ts` y la cascada del servidor en `test:rls`.

import { CASCADE_TABLES, cascadeActionFor } from '../src/db/eventCascade';

describe('cascadeActionFor', () => {
  test('un registro nunca sincronizado se destruye (no hay tombstone que empujar)', () => {
    expect(cascadeActionFor('created')).toBe('destroy');
  });

  test('un registro sincronizado se marca como tombstone', () => {
    expect(cascadeActionFor('synced')).toBe('tombstone');
    expect(cascadeActionFor('updated')).toBe('tombstone');
  });

  test('un tombstone existente se omite (idempotente)', () => {
    expect(cascadeActionFor('deleted')).toBe('skip');
  });

  test('un estado desconocido se trata como sincronizado (borra, no pierde datos)', () => {
    expect(cascadeActionFor('algo-raro')).toBe('tombstone');
  });
});

describe('CASCADE_TABLES', () => {
  test('cubre exactamente los hijos operativos del evento', () => {
    expect([...CASCADE_TABLES].sort()).toEqual([
      'budget_items',
      'guests',
      'providers',
      'timeline_nodes',
    ]);
  });

  test('no incluye tablas pull-only ni la raíz', () => {
    const tables: readonly string[] = CASCADE_TABLES;
    expect(tables).not.toContain('events');
    expect(tables).not.toContain('audit_logs');
    expect(tables).not.toContain('payments');
  });

  test('no repite tablas', () => {
    expect(new Set(CASCADE_TABLES).size).toBe(CASCADE_TABLES.length);
  });
});
