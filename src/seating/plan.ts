// Ocupación del salón sin tocar React Native: se testea en CI sin motor nativo.
// `guests.table_id` es una etiqueta libre (M1, "Mesa 3", …), no una FK: el plano
// conoce la capacidad de las mesas que declara y muestra el resto como "sin
// capacidad definida" en vez de inventarla.

import { DEFAULT_TABLES, type TableDef } from './tables';

export interface SeatGuest {
  id: string;
  name: string;
  tableId?: string | null;
}

export interface TableOccupancy {
  id: string;
  /** `null` cuando la etiqueta no está en las mesas declaradas: capacidad desconocida. */
  seats: number | null;
  seated: number;
  free: number;
  /** Cuántos invitados exceden la capacidad (0 si hay lugar o se desconoce). */
  overflow: number;
  guestIds: string[];
}

export interface SeatingPlan {
  /** Mesas declaradas (en su orden) y luego las etiquetas libres encontradas. */
  tables: TableOccupancy[];
  unassigned: SeatGuest[];
  overflowTables: string[];
  totalGuests: number;
}

export interface SeatAssignment {
  guestId: string;
  tableId: string;
}

export interface AutoSeatResult {
  assignments: SeatAssignment[];
  /** Invitados sin mesa que no entraron: no queda capacidad en las mesas declaradas. */
  unseated: string[];
}

/** Etiqueta normalizada o `null`: una mesa en blanco es "sin mesa". */
export function normalizeTableLabel(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed.length > 0 ? trimmed : null;
}

function tableById(tables: readonly TableDef[], id: string): TableDef | undefined {
  return tables.find((table) => table.id === id);
}

/**
 * Agrupa a los invitados por mesa. Conserva el orden de las mesas declaradas y
 * agrega al final las etiquetas libres que aparezcan en los datos (un CSV puede
 * traer "Mesa 3" sin que exista en el plano). No ordena invitados: el panel
 * decide cómo mostrarlos.
 */
export function buildSeatingPlan(
  guests: readonly SeatGuest[],
  tables: readonly TableDef[] = DEFAULT_TABLES,
): SeatingPlan {
  const byLabel = new Map<string, string[]>();
  const unassigned: SeatGuest[] = [];

  for (const guest of guests) {
    const label = normalizeTableLabel(guest.tableId);
    if (label === null) {
      unassigned.push(guest);
      continue;
    }
    const list = byLabel.get(label);
    if (list) list.push(guest.id);
    else byLabel.set(label, [guest.id]);
  }

  const ordered: TableOccupancy[] = [];
  const seen = new Set<string>();

  const makeOccupancy = (id: string, guestIds: string[]): TableOccupancy => {
    const seats = tableById(tables, id)?.seats ?? null;
    const seated = guestIds.length;
    return {
      id,
      seats,
      seated,
      free: seats === null ? 0 : Math.max(seats - seated, 0),
      overflow: seats === null ? 0 : Math.max(seated - seats, 0),
      guestIds,
    };
  };

  for (const table of tables) {
    seen.add(table.id);
    ordered.push(makeOccupancy(table.id, byLabel.get(table.id) ?? []));
  }
  for (const [label, guestIds] of byLabel) {
    if (seen.has(label)) continue;
    ordered.push(makeOccupancy(label, guestIds));
  }

  return {
    tables: ordered,
    unassigned,
    overflowTables: ordered.filter((table) => table.overflow > 0).map((table) => table.id),
    totalGuests: guests.length,
  };
}

/**
 * Acomodo automático determinista: **sólo sienta a quien no tiene mesa** y nunca
 * mueve a un invitado ya sentado. Llena las mesas declaradas en su orden hasta su
 * capacidad. Las etiquetas libres no reciben invitados (capacidad desconocida).
 */
export function autoSeat(
  guests: readonly SeatGuest[],
  tables: readonly TableDef[] = DEFAULT_TABLES,
): AutoSeatResult {
  const remaining = new Map<string, number>();
  for (const table of tables) remaining.set(table.id, table.seats);

  // Quien ya está sentado ocupa una silla: sin descontarlo, el acomodo llenaría
  // la mesa por encima de su capacidad.
  for (const guest of guests) {
    const label = normalizeTableLabel(guest.tableId);
    if (label === null) continue;
    const free = remaining.get(label);
    if (free !== undefined) remaining.set(label, Math.max(free - 1, 0));
  }

  const assignments: SeatAssignment[] = [];
  const unseated: string[] = [];

  for (const guest of guests) {
    if (normalizeTableLabel(guest.tableId) !== null) continue;
    let placed = false;
    for (const table of tables) {
      const free = remaining.get(table.id) ?? 0;
      if (free <= 0) continue;
      remaining.set(table.id, free - 1);
      assignments.push({ guestId: guest.id, tableId: table.id });
      placed = true;
      break;
    }
    if (!placed) unseated.push(guest.id);
  }

  return { assignments, unseated };
}

/** Línea corta para el encabezado del panel. */
export function seatingSummary(plan: SeatingPlan): string {
  const parts = [`${plan.totalGuests} invitado${plan.totalGuests === 1 ? '' : 's'}`];
  if (plan.unassigned.length > 0) parts.push(`${plan.unassigned.length} sin mesa`);
  for (const id of plan.overflowTables) {
    const table = plan.tables.find((t) => t.id === id);
    if (table) parts.push(`${id} sobrecupo (${table.seated}/${table.seats})`);
  }
  return parts.join(' · ');
}
