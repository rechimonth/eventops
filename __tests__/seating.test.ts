import {
  autoSeat,
  buildSeatingPlan,
  normalizeTableLabel,
  seatingSummary,
  type SeatGuest,
} from '../src/seating/plan';
import type { TableDef } from '../src/seating/tables';

const TABLES: TableDef[] = [
  { id: 'M1', shape: 'round', seats: 2, x: 0, y: 0 },
  { id: 'M2', shape: 'rect', seats: 3, x: 0, y: 0 },
];

const guest = (id: string, tableId?: string | null): SeatGuest => ({
  id,
  name: `Invitado ${id}`,
  tableId,
});

describe('normalizeTableLabel', () => {
  test('recorta y colapsa espacios', () => {
    expect(normalizeTableLabel('  Mesa   3 ')).toBe('Mesa 3');
  });

  test('vacío, null y undefined significan "sin mesa"', () => {
    expect(normalizeTableLabel('   ')).toBeNull();
    expect(normalizeTableLabel('')).toBeNull();
    expect(normalizeTableLabel(null)).toBeNull();
    expect(normalizeTableLabel(undefined)).toBeNull();
  });
});

describe('buildSeatingPlan', () => {
  test('agrupa por mesa y deja aparte a quien no tiene', () => {
    const plan = buildSeatingPlan(
      [guest('a', 'M1'), guest('b'), guest('c', null), guest('d', '  '), guest('e', 'M2')],
      TABLES,
    );

    expect(plan.totalGuests).toBe(5);
    expect(plan.unassigned.map((g) => g.id)).toEqual(['b', 'c', 'd']);
    expect(plan.tables.map((t) => t.id)).toEqual(['M1', 'M2']);
    expect(plan.tables[0]).toMatchObject({ seated: 1, seats: 2, free: 1, overflow: 0 });
    expect(plan.tables[1]).toMatchObject({ seated: 1, seats: 3, free: 2, overflow: 0 });
    expect(plan.overflowTables).toEqual([]);
  });

  test('marca el sobrecupo cuando hay más invitados que sillas', () => {
    const plan = buildSeatingPlan(
      [guest('a', 'M1'), guest('b', 'M1'), guest('c', 'M1')],
      TABLES,
    );
    expect(plan.tables[0]).toMatchObject({ seated: 3, seats: 2, free: 0, overflow: 1 });
    expect(plan.overflowTables).toEqual(['M1']);
  });

  test('las etiquetas libres se muestran al final, sin capacidad inventada', () => {
    const plan = buildSeatingPlan([guest('a', 'Mesa 9'), guest('b', 'M1')], TABLES);
    expect(plan.tables.map((t) => t.id)).toEqual(['M1', 'M2', 'Mesa 9']);
    expect(plan.tables[2]).toMatchObject({ seated: 1, seats: null, free: 0, overflow: 0 });
    expect(plan.overflowTables).toEqual([]);
  });

  test('normaliza la etiqueta al agrupar', () => {
    const plan = buildSeatingPlan([guest('a', ' M1 '), guest('b', 'M1')], TABLES);
    expect(plan.tables[0].guestIds).toEqual(['a', 'b']);
    expect(plan.tables.filter((t) => t.id === 'M1')).toHaveLength(1);
  });

  test('sin invitados devuelve las mesas declaradas vacías', () => {
    const plan = buildSeatingPlan([], TABLES);
    expect(plan.totalGuests).toBe(0);
    expect(plan.unassigned).toEqual([]);
    expect(plan.tables.map((t) => t.seated)).toEqual([0, 0]);
  });
});

describe('autoSeat', () => {
  test('llena en orden de mesa y respeta la capacidad', () => {
    const guests = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => guest(id));
    const result = autoSeat(guests, TABLES);
    expect(result.assignments).toEqual([
      { guestId: 'a', tableId: 'M1' },
      { guestId: 'b', tableId: 'M1' },
      { guestId: 'c', tableId: 'M2' },
      { guestId: 'd', tableId: 'M2' },
      { guestId: 'e', tableId: 'M2' },
    ]);
    expect(result.unseated).toEqual(['f']);
  });

  test('nunca mueve a un invitado ya sentado', () => {
    const result = autoSeat([guest('a', 'M2'), guest('b'), guest('c')], TABLES);
    expect(result.assignments).toEqual([
      { guestId: 'b', tableId: 'M1' },
      { guestId: 'c', tableId: 'M1' },
    ]);
  });

  test('cuenta las sillas ocupadas antes de acomodar', () => {
    const result = autoSeat([guest('a', 'M1'), guest('b'), guest('c'), guest('d')], TABLES);
    // M1 ya tiene 1 de 2 → sólo entra uno; el resto va a M2.
    expect(result.assignments).toEqual([
      { guestId: 'b', tableId: 'M1' },
      { guestId: 'c', tableId: 'M2' },
      { guestId: 'd', tableId: 'M2' },
    ]);
  });

  test('sin mesas declaradas no sienta a nadie', () => {
    const result = autoSeat([guest('a'), guest('b')], []);
    expect(result.assignments).toEqual([]);
    expect(result.unseated).toEqual(['a', 'b']);
  });

  test('sin invitados sin mesa no hay nada que hacer', () => {
    expect(autoSeat([guest('a', 'M1')], TABLES)).toEqual({ assignments: [], unseated: [] });
  });
});

describe('seatingSummary', () => {
  test('resume invitados, sin mesa y sobrecupos', () => {
    const plan = buildSeatingPlan(
      [guest('a', 'M1'), guest('b', 'M1'), guest('c', 'M1'), guest('d')],
      TABLES,
    );
    expect(seatingSummary(plan)).toBe('4 invitados · 1 sin mesa · M1 sobrecupo (3/2)');
  });

  test('singular para un solo invitado', () => {
    expect(seatingSummary(buildSeatingPlan([guest('a', 'M1')], TABLES))).toBe('1 invitado');
  });
});
