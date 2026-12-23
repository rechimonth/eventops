import { canAssignGuestToTable, getTableCapacity, listUnassignedGuests, type SeatGuest } from '../src/seating/seatAssignment';
import { DEFAULT_TABLES } from '../src/seating/tables';

describe('seating capacity', () => {
  const m1 = DEFAULT_TABLES.find((table) => table.id === 'M1')!;

  it('counts seats remaining and never reports negative availability', () => {
    const guests = Array.from({ length: 9 }, (_, index) => ({
      id: String(index),
      tableId: 'M1',
    }));
    expect(getTableCapacity(guests, m1)).toEqual({
      tableId: 'M1',
      seated: 9,
      capacity: 8,
      available: 0,
      full: true,
      overCapacity: 1,
    });
  });

  it('blocks assigning a guest to a full table', () => {
    const guests: SeatGuest[] = Array.from({ length: 8 }, (_, index) => ({
      id: String(index),
      tableId: 'M1',
    }));
    guests.push({ id: 'unseated' });
    expect(canAssignGuestToTable(guests, 'unseated', m1)).toBe(false);
  });

  it('allows moving a guest into a table with one free seat', () => {
    const guests: SeatGuest[] = Array.from({ length: 7 }, (_, index) => ({
      id: String(index),
      tableId: 'M1',
    }));
    guests.push({ id: 'moving', tableId: 'M2' });
    expect(canAssignGuestToTable(guests, 'moving', m1)).toBe(true);
  });

  it('treats assignment to the current table as an idempotent no-op', () => {
    expect(canAssignGuestToTable([{ id: 'g1', tableId: 'M1' }], 'g1', m1)).toBe(true);
  });

  it('rejects unknown guests and lists guests without a table', () => {
    const guests = [{ id: 'g1', tableId: null }, { id: 'g2', tableId: 'M2' }];
    expect(canAssignGuestToTable(guests, 'missing', m1)).toBe(false);
    expect(listUnassignedGuests(guests)).toEqual([{ id: 'g1', tableId: null }]);
  });
});
