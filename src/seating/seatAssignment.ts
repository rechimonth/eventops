import type { TableDef } from './tables';

export interface SeatGuest {
  id: string;
  tableId?: string | null;
}

export interface TableCapacity {
  tableId: string;
  seated: number;
  capacity: number;
  available: number;
  full: boolean;
  overCapacity: number;
}

export function getTableCapacity(guests: readonly SeatGuest[], table: TableDef): TableCapacity {
  const seated = guests.filter((guest) => guest.tableId === table.id).length;
  const capacity = Math.max(0, Math.floor(table.seats));
  return {
    tableId: table.id,
    seated,
    capacity,
    available: Math.max(0, capacity - seated),
    full: seated >= capacity,
    overCapacity: Math.max(0, seated - capacity),
  };
}

/**
 * A guest already assigned to this table is an idempotent no-op. Moving a
 * guest from another table does not consume two seats: the selected guest is
 * excluded from the target table's occupancy check.
 */
export function canAssignGuestToTable(
  guests: readonly SeatGuest[],
  guestId: string,
  table: TableDef,
): boolean {
  const guest = guests.find((item) => item.id === guestId);
  if (!guest) return false;
  if (guest.tableId === table.id) return true;
  const occupiedAfterMove = guests.filter(
    (item) => item.id !== guestId && item.tableId === table.id,
  ).length;
  return occupiedAfterMove < Math.max(0, Math.floor(table.seats));
}

export function listUnassignedGuests(guests: readonly SeatGuest[]): SeatGuest[] {
  return guests.filter((guest) => !guest.tableId);
}
