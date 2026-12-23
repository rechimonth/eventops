export type KioskRsvpFilter = 'all' | 'pending' | 'confirmed' | 'declined';

export interface KioskGuestRecord {
  id: string;
  name: string;
  tableId?: string | null;
  dietary?: string | null;
  rsvpStatus: string;
}

export interface KioskRsvpCounts {
  total: number;
  pending: number;
  confirmed: number;
  declined: number;
}

export function summarizeKioskGuests(guests: readonly KioskGuestRecord[]): KioskRsvpCounts {
  return guests.reduce<KioskRsvpCounts>((counts, guest) => {
    counts.total += 1;
    if (guest.rsvpStatus === 'pending') counts.pending += 1;
    if (guest.rsvpStatus === 'confirmed') counts.confirmed += 1;
    if (guest.rsvpStatus === 'declined') counts.declined += 1;
    return counts;
  }, { total: 0, pending: 0, confirmed: 0, declined: 0 });
}

export function filterKioskGuests(
  guests: readonly KioskGuestRecord[],
  query: string,
  status: KioskRsvpFilter,
): KioskGuestRecord[] {
  const normalizedQuery = query.trim().toLocaleLowerCase('es-AR');
  return guests.filter((guest) => {
    if (status !== 'all' && guest.rsvpStatus !== status) return false;
    if (!normalizedQuery) return true;
    const haystack = [guest.name, guest.tableId ?? '']
      .join(' ')
      .toLocaleLowerCase('es-AR');
    return haystack.includes(normalizedQuery);
  });
}

export type KioskEventRole = 'owner' | 'manager' | 'staff';

export function canConfirmKioskRsvp(role: KioskEventRole | null): boolean {
  return role === 'owner' || role === 'manager';
}
