import { canConfirmKioskRsvp, filterKioskGuests, summarizeKioskGuests, type KioskGuestRecord } from '../src/guest/kiosk';

const guests: KioskGuestRecord[] = [
  { id: '1', name: 'Ana Pérez', tableId: 'M1', rsvpStatus: 'confirmed', dietary: 'sin gluten' },
  { id: '2', name: 'Bruno Díaz', tableId: 'M2', rsvpStatus: 'pending' },
  { id: '3', name: 'Carla Gómez', tableId: undefined, rsvpStatus: 'declined' },
  { id: '4', name: 'Damián Ruiz', tableId: 'M2', rsvpStatus: 'pending' },
];

describe('guest kiosk data helpers', () => {
  it('summarizes all RSVP states without losing unknown statuses from total', () => {
    expect(summarizeKioskGuests([...guests, {
      id: '5', name: 'Elena', rsvpStatus: 'future-state',
    }])).toEqual({
      total: 5,
      pending: 2,
      confirmed: 1,
      declined: 1,
    });
  });

  it('filters by guest name case-insensitively', () => {
    expect(filterKioskGuests(guests, 'ANA', 'all').map((guest) => guest.id)).toEqual(['1']);
  });

  it('filters by table assignment', () => {
    expect(filterKioskGuests(guests, 'm2', 'all').map((guest) => guest.id)).toEqual(['2', '4']);
  });

  it('combines status and search filters', () => {
    expect(filterKioskGuests(guests, 'm2', 'pending').map((guest) => guest.id)).toEqual(['2', '4']);
    expect(filterKioskGuests(guests, 'm1', 'pending')).toEqual([]);
  });

  it('returns all guests when query is blank and status is all', () => {
    expect(filterKioskGuests(guests, '  ', 'all')).toEqual(guests);
  });

  it('allows only owner and manager to confirm RSVP from the kiosk', () => {
    expect(canConfirmKioskRsvp('owner')).toBe(true);
    expect(canConfirmKioskRsvp('manager')).toBe(true);
    expect(canConfirmKioskRsvp('staff')).toBe(false);
    expect(canConfirmKioskRsvp(null)).toBe(false);
  });
});
