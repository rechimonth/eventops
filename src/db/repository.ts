import { Database, Model, Q } from '@nozbe/watermelondb';
import type { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { newUuid } from '../lib/uuid';
import { generateInviteSlug, isValidInviteSlug } from '../lib/inviteSlug';
import { planInviteRotation } from '../live/inviteRotation';
import { checkInKind, nextProviderStatus, PROVIDER_FLOW, type ProviderStatus } from '../logistics/dispatch';
import { sameGuest, type GuestImportRow } from '../guests/guestCsv';
import { CASCADE_TABLES, cascadeActionFor } from './eventCascade';
import {
  AuditLogModel,
  BudgetItemModel,
  EventModel,
  GuestModel,
  PaymentModel,
  ProviderModel,
  TimelineNodeModel,
} from './models';

// HITO 11: capa de datos local-first.
// La UI lee y escribe SIEMPRE contra WatermelonDB; el motor de sync (syncEngine)
// empuja/trae después. Recibe `Database` por parámetro (DI) para poder probarse
// con un adaptador LokiJS real, sin el singleton de producción.
//
// Reglas de escritura:
// - id = UUID v4 (columna `uuid` en Postgres).
// - last_write_at = Date.now() (reloj LWW) y last_writer = auth.uid().
// - Borrado = tombstone local (markAsDeleted) para que el sync lo propague como
//   soft delete; un registro nunca sincronizado se destruye directamente.

const now = () => Date.now();

export function observeEvents(db: Database): Observable<EventModel[]> {
  return db.get<EventModel>('events').query(Q.where('is_deleted', false)).observe();
}

export function observeGuests(db: Database, eventId: string): Observable<GuestModel[]> {
  return db
    .get<GuestModel>('guests')
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false))
    .observe();
}

export function observeProviders(db: Database, eventId: string): Observable<ProviderModel[]> {
  return db
    .get<ProviderModel>('providers')
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false))
    .observe();
}

export function observeTimeline(db: Database, eventId: string): Observable<TimelineNodeModel[]> {
  // `Q.sortBy('sort_order')` no desempata: con sort_order repetido el orden
  // depende del adaptador. Se ordena en JS con el mismo criterio que usa
  // `moveTimelineNode`, así la UI y el reordenamiento ven la misma secuencia.
  return db
    .get<TimelineNodeModel>('timeline_nodes')
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false))
    .observe()
    .pipe(map(orderTimeline));
}

export function observeBudget(db: Database, eventId: string): Observable<BudgetItemModel[]> {
  return db
    .get<BudgetItemModel>('budget_items')
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false))
    .observe();
}

/**
 * HITO 41: bitácora local del evento, más reciente primero. La llena el pull
 * (`audit_logs` es pull-only); acá solo se lee. El tope evita renderizar miles
 * de filas en el teléfono.
 */
export function observeAuditLogs(
  db: Database,
  eventId: string,
  limit = 50,
): Observable<AuditLogModel[]> {
  const capped = Math.max(1, Math.min(Math.floor(limit) || 50, 200));
  return db
    .get<AuditLogModel>('audit_logs')
    .query(Q.where('event_id', eventId), Q.sortBy('updated_at', Q.desc), Q.take(capped))
    .observe();
}

/**
 * HITO 73: cobros del evento, más recientes primero. Los llena el pull desde la
 * vista `public.payments` (pull-only) y RLS ya limita a los eventos del dueño.
 * Acá solo se lee.
 */
export function observePayments(
  db: Database,
  eventId: string,
  limit = 50,
): Observable<PaymentModel[]> {
  const capped = Math.max(1, Math.min(Math.floor(limit) || 50, 200));
  return db
    .get<PaymentModel>('payments')
    .query(Q.where('event_id', eventId), Q.sortBy('received_at', Q.desc), Q.take(capped))
    .observe();
}

// HITO 74: el resumen (total cobrado y conteos por estado) debe cubrir todos
// los cobros del evento, no sólo los primeros que muestra la lista. Los pagos
// de un evento son acotados por la cantidad de transacciones, así que se leen
// completos; la lista que se dibuja sí se limita.
export function observeEventPayments(db: Database, eventId: string): Observable<PaymentModel[]> {
  return db
    .get<PaymentModel>('payments')
    .query(Q.where('event_id', eventId), Q.sortBy('received_at', Q.desc))
    .observe();
}

export interface NewEventInput {
  ownerId: string;
  name: string;
  eventDate: Date;
  mode?: 'zen' | 'mission' | 'kiosk';
  venue?: string;
  venueLat?: number;
  venueLng?: number;
  guestCount?: number;
}

export async function createEvent(db: Database, input: NewEventInput, writer?: string): Promise<EventModel> {
  const coords = resolveVenueCoords({}, { venueLat: input.venueLat, venueLng: input.venueLng });
  const events = db.get<EventModel>('events');
  return db.write(async () =>
    events.create((e) => {
      e._raw.id = newUuid();
      e.ownerId = input.ownerId;
      e.name = input.name;
      e.eventDate = input.eventDate;
      if (input.venue !== undefined) e.venue = input.venue;
      applyVenueCoords(e, coords);
      e.mode = input.mode ?? 'zen';
      e.guestCount = input.guestCount ?? 0;
      e.isDeleted = false;
      e.lastWriteAt = now();
      if (writer !== undefined) e.lastWriter = writer;
    }),
  );
}

export interface UpdateEventInput {
  name?: string;
  eventDate?: Date;
  /** `null` limpia el venue; `undefined` deja el valor actual. */
  venue?: string | null;
  /** `null` limpia las coordenadas; `undefined` deja el valor actual. */
  venueLat?: number | null;
  venueLng?: number | null;
}

/**
 * Edita el evento raíz. Solo valida los campos enviados contra los valores ya
 * guardados, así un cambio parcial (p. ej. solo el venue) no exige reenviar
 * nombre y fecha. `ownerId`, `mode` y `guestCount` no se tocan desde acá.
 */
export async function updateEvent(
  db: Database,
  eventId: string,
  input: UpdateEventInput,
  writer?: string,
): Promise<EventModel> {
  const event = await db.get<EventModel>('events').find(eventId);

  const name = input.name === undefined ? event.name : input.name.trim();
  if (!name) throw new Error('El evento necesita un nombre');

  const eventDate = input.eventDate ?? event.eventDate;
  if (!(eventDate instanceof Date) || Number.isNaN(eventDate.getTime())) {
    throw new Error('El evento necesita una fecha válida');
  }

  const coords = resolveVenueCoords(
    { lat: event.venueLat, lng: event.venueLng },
    { venueLat: input.venueLat, venueLng: input.venueLng },
  );

  return db.write(async () =>
    event.update((e) => {
      e.name = name;
      e.eventDate = eventDate;
      if (input.venue !== undefined) e.venue = normalizeOptionalText(input.venue);
      applyVenueCoords(e, coords);
      e.lastWriteAt = now();
      if (writer !== undefined) e.lastWriter = writer;
    }),
  );
}

export interface NewGuestInput {
  eventId: string;
  fullName: string;
  phone?: string;
  dietary?: string;
  tableId?: string;
  source?: 'contacts' | 'manual' | 'whatsapp';
  inviteSlug?: string;
}

export async function createGuest(db: Database, input: NewGuestInput, writer?: string): Promise<GuestModel> {
  const fullName = input.fullName.trim();
  if (!fullName) throw new Error('El invitado necesita un nombre');
  const inviteSlug = input.inviteSlug ?? generateInviteSlug();
  if (!isValidInviteSlug(inviteSlug)) throw new Error('invite_slug inválido');
  const guests = db.get<GuestModel>('guests');
  return db.write(async () =>
    guests.create((g) => {
      g._raw.id = newUuid();
      g.eventId = input.eventId;
      g.fullName = fullName;
      g.inviteSlug = inviteSlug;
      if (input.phone !== undefined) g.phone = input.phone;
      if (input.dietary !== undefined) g.dietary = input.dietary;
      if (input.tableId !== undefined) g.tableId = input.tableId;
      g.source = input.source ?? 'manual';
      g.rsvp = 'pending';
      g.isDeleted = false;
      g.lastWriteAt = now();
      if (writer !== undefined) g.lastWriter = writer;
    }),
  );
}

/**
 * HITO 92: alta masiva local-first. Una sola escritura (`batch`) para que la
 * lista quede consistente y el sync la empuje como un conjunto de filas creadas;
 * no toca la red, así que funciona igual sin conexión.
 */
export async function importGuests(
  db: Database,
  eventId: string,
  rows: GuestImportRow[],
  writer?: string,
): Promise<number> {
  if (!eventId.trim()) throw new Error('Elegí un evento antes de importar invitados');
  if (rows.length === 0) throw new Error('No hay invitados para importar');
  const guests = db.get<GuestModel>('guests');
  const importedAt = now();

  const stored = await guests
    .query(Q.where('event_id', eventId), Q.where('is_deleted', false))
    .fetch();
  const known = stored.map((guest) => ({ fullName: guest.fullName, phone: guest.phone }));

  // El parser ya descarta lo que está en la lista, pero un panel con estado viejo
  // (o un import previo todavía no observado) puede reenviarlo: se vuelve a mirar
  // la base antes de escribir para no duplicar.
  const toCreate = rows.filter((row) => {
    const fullName = row.fullName.trim();
    if (!fullName) throw new Error('Toda fila importada necesita un nombre');
    const candidate = { fullName, phone: row.phone };
    if (known.some((guest) => sameGuest(guest, candidate))) return false;
    known.push(candidate);
    return true;
  });

  const prepared = toCreate.map((row) => {
    const fullName = row.fullName.trim();
    return guests.prepareCreate((g) => {
      g._raw.id = newUuid();
      g.eventId = eventId;
      g.fullName = fullName;
      g.inviteSlug = generateInviteSlug();
      if (row.phone !== undefined) g.phone = row.phone;
      if (row.dietary !== undefined) g.dietary = row.dietary;
      if (row.tableId !== undefined) g.tableId = row.tableId;
      g.source = 'manual';
      g.rsvp = 'pending';
      g.isDeleted = false;
      g.lastWriteAt = importedAt;
      if (writer !== undefined) g.lastWriter = writer;
    });
  });

  if (prepared.length === 0) return 0;
  await db.write(async () => db.batch(...prepared));
  return prepared.length;
}

export async function assignGuestTable(
  db: Database,
  guestId: string,
  tableId: string,
  writer?: string,
): Promise<GuestModel> {
  const table = tableId.trim();
  if (!table) throw new Error('La mesa necesita un identificador');
  const guest = await db.get<GuestModel>('guests').find(guestId);
  return db.write(async () =>
    guest.update((g) => {
      g.tableId = table;
      g.lastWriteAt = now();
      if (writer !== undefined) g.lastWriter = writer;
    }),
  );
}

/** Saca al invitado de su mesa. La columna remota es nullable, así que `null` viaja. */
export async function unassignGuestTable(
  db: Database,
  guestId: string,
  writer?: string,
): Promise<GuestModel> {
  const guest = await db.get<GuestModel>('guests').find(guestId);
  if (guest.tableId === null || guest.tableId === undefined) return guest;
  return db.write(async () =>
    guest.update((g) => {
      g.tableId = null;
      g.lastWriteAt = now();
      if (writer !== undefined) g.lastWriter = writer;
    }),
  );
}

/**
 * Acomodo automático en una sola escritura: el panel calcula las asignaciones
 * con `autoSeat` y las aplica acá. Valida todo antes de escribir, así una lista
 * con un id inexistente no deja el salón a medio acomodar.
 */
export async function assignGuestTables(
  db: Database,
  assignments: ReadonlyArray<{ guestId: string; tableId: string }>,
  writer?: string,
): Promise<number> {
  if (assignments.length === 0) return 0;

  const byGuest = new Map<string, string>();
  for (const { guestId, tableId } of assignments) {
    const table = tableId.trim();
    if (!table) throw new Error('La mesa necesita un identificador');
    byGuest.set(guestId, table); // un invitado no puede quedar en dos mesas
  }

  const guests = db.get<GuestModel>('guests');
  const entries = [...byGuest.entries()];
  const found = await Promise.all(entries.map(([id]) => guests.find(id)));
  const stamp = now();

  await db.write(async () =>
    db.batch(
      ...found.map((guest, index) =>
        guest.prepareUpdate((g) => {
          g.tableId = entries[index][1];
          g.lastWriteAt = stamp;
          if (writer !== undefined) g.lastWriter = writer;
        }),
      ),
    ),
  );

  return found.length;
}


export async function confirmGuestRsvp(
  db: Database,
  guestId: string,
  writer?: string,
): Promise<GuestModel> {
  const guest = await db.get<GuestModel>('guests').find(guestId);
  if (guest.rsvp === 'confirmed') return guest;
  return db.write(async () =>
    guest.update((g) => {
      g.rsvp = 'confirmed';
      g.lastWriteAt = now();
      if (writer !== undefined) g.lastWriter = writer;
    }),
  );
}

/** Texto opcional: `null` limpia el campo, `''`/espacios también; `undefined` no lo toca. */
function normalizeOptionalText(value: string | null): string | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

// HITO 19: coordenadas del venue. Se validan como par: una latitud sin longitud
// (o al revés) no describe un punto y dejaría el evento en un estado ambiguo.
const COORD_LIMITS = { lat: 90, lng: 180 } as const;

interface VenueCoords {
  lat: number | null;
  lng: number | null;
}

function validateCoordinate(value: number, label: string, limit: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} inválida`);
  }
  if (value < -limit || value > limit) {
    throw new Error(`${label} fuera de rango (-${limit}..${limit})`);
  }
  return value;
}

/**
 * Combina los valores actuales con los del input. `null` explícito limpia;
 * `undefined` conserva. Devuelve el par final o lanza si queda a medias o fuera
 * de rango, de modo que un cambio inválido no se escriba nunca.
 */
function resolveVenueCoords(
  current: { lat?: number; lng?: number },
  input: { venueLat?: number | null; venueLng?: number | null },
): VenueCoords {
  const lat = input.venueLat === undefined ? current.lat ?? null : input.venueLat;
  const lng = input.venueLng === undefined ? current.lng ?? null : input.venueLng;
  if ((lat === null) !== (lng === null)) {
    throw new Error('Latitud y longitud deben informarse juntas (o ambas vacías)');
  }
  if (lat === null || lng === null) return { lat: null, lng: null };
  return {
    lat: validateCoordinate(lat, 'Latitud', COORD_LIMITS.lat),
    lng: validateCoordinate(lng, 'Longitud', COORD_LIMITS.lng),
  };
}

function applyVenueCoords(event: EventModel, coords: VenueCoords): void {
  event.venueLat = coords.lat ?? undefined;
  event.venueLng = coords.lng ?? undefined;
}

export interface UpdateGuestInput {
  fullName?: string;
  /** `null` limpia el teléfono; `undefined` deja el valor actual. */
  phone?: string | null;
  /** `null` limpia la restricción dietaria; `undefined` deja el valor actual. */
  dietary?: string | null;
}

/**
 * Edita un invitado ya cargado. Solo se validan los campos enviados, así que un
 * cambio parcial (p. ej. solo el teléfono) no exige reenviar el nombre ni pisa
 * mesa/RSVP. Registra el reloj LWW y el writer.
 */
export async function updateGuest(
  db: Database,
  guestId: string,
  input: UpdateGuestInput,
  writer?: string,
): Promise<GuestModel> {
  const guest = await db.get<GuestModel>('guests').find(guestId);
  const fullName = input.fullName === undefined ? guest.fullName : input.fullName.trim();
  if (!fullName) throw new Error('El invitado necesita un nombre');

  return db.write(async () =>
    guest.update((g) => {
      g.fullName = fullName;
      if (input.phone !== undefined) g.phone = normalizeOptionalText(input.phone);
      if (input.dietary !== undefined) g.dietary = normalizeOptionalText(input.dietary);
      g.lastWriteAt = now();
      if (writer !== undefined) g.lastWriter = writer;
    }),
  );
}

/**
 * HITO 65: rota la capability del invitado. El slug anterior deja de servir
 * cuando el cambio llega a Supabase (push); hasta entonces el backend sigue
 * aceptando el viejo, porque la rotación es local-first como toda escritura.
 */
export async function rotateGuestInviteSlug(
  db: Database,
  guestId: string,
  writer?: string,
  generate: () => string = generateInviteSlug,
): Promise<GuestModel> {
  const guest = await db.get<GuestModel>('guests').find(guestId);
  if (guest.isDeleted) throw new Error('No se puede rotar el enlace de un invitado borrado');

  const plan = planInviteRotation({ currentSlug: guest.inviteSlug, generate });
  if (!plan.ok) throw new Error(plan.message);

  return db.write(async () =>
    guest.update((g) => {
      g.inviteSlug = plan.slug;
      g.lastWriteAt = now();
      if (writer !== undefined) g.lastWriter = writer;
    }),
  );
}

export interface NewProviderInput {
  eventId: string;
  name: string;
  category: string;
  phone?: string;
  status?: ProviderStatus;
  scheduledAt?: number;
  durationMin?: number;
  dependsOn?: string;
  qrToken?: string;
}

const DEFAULT_PROVIDER_DURATION_MIN = 60;

export async function createProvider(
  db: Database,
  input: NewProviderInput,
  writer?: string,
): Promise<ProviderModel> {
  const name = input.name.trim();
  if (!name) throw new Error('El proveedor necesita un nombre');
  const category = input.category.trim();
  if (!category) throw new Error('El proveedor necesita una categoría');

  const providers = db.get<ProviderModel>('providers');
  return db.write(async () =>
    providers.create((p) => {
      p._raw.id = newUuid();
      p.eventId = input.eventId;
      p.category = category;
      p.name = name;
      if (input.phone !== undefined) p.phone = input.phone;
      p.status = input.status ?? PROVIDER_FLOW[0];
      if (input.scheduledAt !== undefined) p.scheduledAt = input.scheduledAt;
      p.durationMin = input.durationMin ?? DEFAULT_PROVIDER_DURATION_MIN;
      if (input.dependsOn !== undefined) p.dependsOn = input.dependsOn;
      p.qrToken = input.qrToken ?? `QR-${newUuid()}`;
      p.isDeleted = false;
      p.lastWriteAt = now();
      if (writer !== undefined) p.lastWriter = writer;
    }),
  );
}

export interface UpdateProviderInput {
  name?: string;
  category?: string;
  /** `null` limpia el teléfono; `undefined` deja el valor actual. */
  phone?: string | null;
}

/**
 * Edita un proveedor ya cargado (nombre, categoría, teléfono). No toca estado de
 * despacho, agenda, dependencias ni QR: esos se gobiernan por sus propias
 * operaciones. Parcial y con reloj LWW + writer.
 */
export async function updateProvider(
  db: Database,
  providerId: string,
  input: UpdateProviderInput,
  writer?: string,
): Promise<ProviderModel> {
  const provider = await db.get<ProviderModel>('providers').find(providerId);
  const name = input.name === undefined ? provider.name : input.name.trim();
  if (!name) throw new Error('El proveedor necesita un nombre');
  const category = input.category === undefined ? provider.category : input.category.trim();
  if (!category) throw new Error('El proveedor necesita una categoría');

  return db.write(async () =>
    provider.update((p) => {
      p.name = name;
      p.category = category;
      if (input.phone !== undefined) p.phone = normalizeOptionalText(input.phone);
      p.lastWriteAt = now();
      if (writer !== undefined) p.lastWriter = writer;
    }),
  );
}

export interface NewTimelineNodeInput {
  eventId: string;
  title: string;
  startsAt: number;
  endsAt: number;
  providerId?: string;
  sortOrder?: number;
}

/** Siguiente `sort_order` del evento (máximo actual + 1), para no reordenar al insertar. */
async function nextSortOrder(db: Database, eventId: string): Promise<number> {
  const rows = await db
    .get<TimelineNodeModel>('timeline_nodes')
    .query(Q.where('event_id', eventId))
    .fetch();
  return rows.reduce((max, node) => Math.max(max, node.sortOrder), -1) + 1;
}

export async function createTimelineNode(
  db: Database,
  input: NewTimelineNodeInput,
  writer?: string,
): Promise<TimelineNodeModel> {
  const title = input.title.trim();
  if (!title) throw new Error('El nodo necesita un título');
  if (!Number.isFinite(input.startsAt) || !Number.isFinite(input.endsAt)) {
    throw new Error('El nodo necesita fechas válidas');
  }
  if (input.endsAt < input.startsAt) {
    throw new Error('La hora de fin no puede ser anterior a la de inicio');
  }

  const sortOrder = input.sortOrder ?? (await nextSortOrder(db, input.eventId));
  const nodes = db.get<TimelineNodeModel>('timeline_nodes');
  return db.write(async () =>
    nodes.create((n) => {
      n._raw.id = newUuid();
      n.eventId = input.eventId;
      if (input.providerId !== undefined) n.providerId = input.providerId;
      n.title = title;
      n.startsAt = input.startsAt;
      n.endsAt = input.endsAt;
      n.sortOrder = sortOrder;
      n.isDeleted = false;
      n.lastWriteAt = now();
      if (writer !== undefined) n.lastWriter = writer;
    }),
  );
}

export interface UpdateTimelineNodeInput {
  title?: string;
  startsAt?: number;
  endsAt?: number;
  /** `null` desvincula el proveedor; `undefined` deja el valor actual. */
  providerId?: string | null;
}

/**
 * Edita un nodo del cronograma. Solo se validan los campos enviados, contra los
 * valores ya guardados, para que un cambio parcial (p. ej. solo el título) no
 * rompa un rango horario que sigue siendo válido.
 */
export async function updateTimelineNode(
  db: Database,
  nodeId: string,
  input: UpdateTimelineNodeInput,
  writer?: string,
): Promise<TimelineNodeModel> {
  const node = await db.get<TimelineNodeModel>('timeline_nodes').find(nodeId);

  const title = input.title === undefined ? node.title : input.title.trim();
  if (!title) throw new Error('El nodo necesita un título');

  const startsAt = input.startsAt ?? node.startsAt;
  const endsAt = input.endsAt ?? node.endsAt;
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt)) {
    throw new Error('El nodo necesita fechas válidas');
  }
  if (endsAt < startsAt) {
    throw new Error('La hora de fin no puede ser anterior a la de inicio');
  }

  return db.write(async () =>
    node.update((n) => {
      n.title = title;
      n.startsAt = startsAt;
      n.endsAt = endsAt;
      if (input.providerId !== undefined) n.providerId = input.providerId ?? undefined;
      n.lastWriteAt = now();
      if (writer !== undefined) n.lastWriter = writer;
    }),
  );
}

/**
 * Mueve un nodo una posición arriba/abajo dentro de su evento. Reordena el array
 * completo y reescribe `sort_order = índice` solo en los nodos que cambiaron de
 * posición (en el caso normal, dos), para no generar churn de sync innecesario.
 * En los extremos es no-op: devuelve el nodo sin escribir.
 */
export async function moveTimelineNode(
  db: Database,
  nodeId: string,
  direction: 'up' | 'down',
  writer?: string,
): Promise<TimelineNodeModel> {
  const node = await db.get<TimelineNodeModel>('timeline_nodes').find(nodeId);
  const siblings = await db
    .get<TimelineNodeModel>('timeline_nodes')
    .query(Q.where('event_id', node.eventId), Q.where('is_deleted', false))
    .fetch();
  const ordered = orderTimeline(siblings);

  const from = ordered.findIndex((n) => n.id === nodeId);
  const to = direction === 'up' ? from - 1 : from + 1;
  if (from === -1 || to < 0 || to >= ordered.length) return node;

  const reordered = [...ordered];
  [reordered[from], reordered[to]] = [reordered[to], reordered[from]];

  const moved = reordered
    .map((n, index) => ({ node: n, index }))
    .filter(({ node: n, index }) => n.sortOrder !== index);
  if (moved.length === 0) return node;

  const at = now();
  await db.write(async () =>
    Promise.all(
      moved.map(({ node: n, index }) =>
        n.update((row) => {
          row.sortOrder = index;
          row.lastWriteAt = at;
          if (writer !== undefined) row.lastWriter = writer;
        }),
      ),
    ),
  );
  return node;
}

/** Orden estable: `sort_order`, y ante empates `created_at` y luego `id`. */
function orderTimeline(nodes: TimelineNodeModel[]): TimelineNodeModel[] {
  return [...nodes].sort(
    (a, b) =>
      a.sortOrder - b.sortOrder ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  );
}

export async function advanceProvider(
  db: Database,
  providerId: string,
  writer?: string,
): Promise<ProviderModel> {
  const provider = await db.get<ProviderModel>('providers').find(providerId);
  const next = nextProviderStatus(provider.status);
  if (next === provider.status) return provider;
  return db.write(async () =>
    provider.update((p) => {
      p.status = next;
      p.lastWriteAt = now();
      if (writer !== undefined) p.lastWriter = writer;
    }),
  );
}

/**
 * Busca un proveedor por su token de QR dentro de un evento. Acotado al evento
 * para que un token de otro evento (u otro inquilino) no se pueda operar desde
 * acá; el pull ya filtra por RLS, pero la búsqueda no debe ampliar el alcance.
 */
export async function findProviderByQrToken(
  db: Database,
  eventId: string,
  qrToken: string,
): Promise<ProviderModel | null> {
  const token = qrToken.trim();
  if (!token) return null;
  const rows = await db
    .get<ProviderModel>('providers')
    .query(
      Q.where('event_id', eventId),
      Q.where('qr_token', token),
      Q.where('is_deleted', false),
    )
    .fetch();
  return rows[0] ?? null;
}

export type QrCheckInResult =
  | { ok: true; kind: 'advance' | 'done'; status: string; provider: ProviderModel }
  | { ok: false; reason: 'not_found' | 'terminal' | 'unknown'; status?: string };

/**
 * Check-in por QR, offline-first: escribe en WatermelonDB y el syncEngine lo
 * empuja después. `late`/`cancelled` (y cualquier estado desconocido) no se
 * avanzan: se reportan para que una persona decida.
 */
export async function checkInProviderByQr(
  db: Database,
  eventId: string,
  qrToken: string,
  writer?: string,
): Promise<QrCheckInResult> {
  const provider = await findProviderByQrToken(db, eventId, qrToken);
  if (!provider) return { ok: false, reason: 'not_found' };

  const kind = checkInKind(provider.status);
  if (kind === 'terminal' || kind === 'unknown') {
    return { ok: false, reason: kind, status: provider.status };
  }
  if (kind === 'done') {
    return { ok: true, kind: 'done', status: provider.status, provider };
  }

  const updated = await advanceProvider(db, provider.id, writer);
  return { ok: true, kind: 'advance', status: updated.status, provider: updated };
}

export interface NewBudgetItemInput {
  eventId: string;
  concept: string;
  amount: number;
  taxRate?: number;
}

export async function createBudgetItem(
  db: Database,
  input: NewBudgetItemInput,
  writer?: string,
): Promise<BudgetItemModel> {
  const concept = input.concept.trim();
  if (!concept) throw new Error('El ítem de presupuesto necesita un concepto');
  if (!Number.isFinite(input.amount) || input.amount < 0) {
    throw new Error('El monto debe ser un número mayor o igual a cero');
  }
  const taxRate = input.taxRate ?? 0.21;
  if (!Number.isFinite(taxRate) || taxRate < 0) {
    throw new Error('La alícuota debe ser un número mayor o igual a cero');
  }

  const items = db.get<BudgetItemModel>('budget_items');
  return db.write(async () =>
    items.create((b) => {
      b._raw.id = newUuid();
      b.eventId = input.eventId;
      b.concept = concept;
      b.amount = input.amount;
      b.taxRate = taxRate;
      b.isDeleted = false;
      b.lastWriteAt = now();
      if (writer !== undefined) b.lastWriter = writer;
    }),
  );
}

export interface UpdateBudgetItemInput {
  concept?: string;
  amount?: number;
  taxRate?: number;
}

/**
 * Edita un ítem de presupuesto (concepto, monto, alícuota) de forma parcial. Los
 * campos no enviados conservan su valor; todos los enviados se validan.
 */
export async function updateBudgetItem(
  db: Database,
  itemId: string,
  input: UpdateBudgetItemInput,
  writer?: string,
): Promise<BudgetItemModel> {
  const item = await db.get<BudgetItemModel>('budget_items').find(itemId);
  const concept = input.concept === undefined ? item.concept : input.concept.trim();
  if (!concept) throw new Error('El ítem de presupuesto necesita un concepto');
  const amount = input.amount ?? item.amount;
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('El monto debe ser un número mayor o igual a cero');
  }
  const taxRate = input.taxRate ?? item.taxRate;
  if (!Number.isFinite(taxRate) || taxRate < 0) {
    throw new Error('La alícuota debe ser un número mayor o igual a cero');
  }

  return db.write(async () =>
    item.update((b) => {
      b.concept = concept;
      b.amount = amount;
      b.taxRate = taxRate;
      b.lastWriteAt = now();
      if (writer !== undefined) b.lastWriter = writer;
    }),
  );
}

export async function setBudgetItemAmount(
  db: Database,
  itemId: string,
  amount: number,
  writer?: string,
): Promise<BudgetItemModel> {
  return updateBudgetItem(db, itemId, { amount }, writer);
}

/** Tablas que la UI puede borrar con tombstone (no incluye `audit_logs`: es server-side). */
export type DeletableTable = 'events' | 'guests' | 'providers' | 'budget_items' | 'timeline_nodes';

/**
 * Borrado lógico local. Un registro ya sincronizado se marca como tombstone para
 * que el push lo propague (soft delete). Uno nunca sincronizado se destruye:
 * WatermelonDB no permite `markAsDeleted` sobre `_status === 'created'`.
 * Idempotente: si el registro ya no existe (o ya es tombstone), no falla.
 *
 * HITO 87: borrar un `events` arrastra a sus hijos (`softDeleteEvent`). Sin eso,
 * invitados, proveedores, presupuesto y cronograma quedaban vivos y se seguían
 * trayendo en cada pull.
 */
export async function softDeleteRecord(
  db: Database,
  table: DeletableTable,
  id: string,
): Promise<void> {
  if (table === 'events') return softDeleteEvent(db, id);

  let record: Model;
  try {
    record = await db.get<Model>(table).find(id);
  } catch {
    return; // ya no existe: el estado final buscado ya se cumple
  }
  if (record._raw._status === 'deleted') return;
  if (record._raw._status === 'created') {
    await db.write(async () => record.destroyPermanently());
    return;
  }
  await db.write(async () => record.markAsDeleted());
}

/**
 * HITO 87: borra un evento y, en la misma transacción local, sus invitados,
 * proveedores, ítems de presupuesto y nodos de cronograma.
 *
 * El servidor replica la cascada (migración 0028), así que empujar sólo el
 * tombstone del evento bastaría; marcar los hijos igual deja la UI consistente
 * al instante (sin esperar al pull) y propaga el borrado aunque el dispositivo
 * no vuelva a sincronizar nunca.
 *
 * Los hijos nunca sincronizados se destruyen (no hay tombstone que empujar) y
 * los ya borrados se omiten, igual que `softDeleteRecord`.
 */
export async function softDeleteEvent(db: Database, eventId: string): Promise<void> {
  const events = db.get<EventModel>('events');
  let event: EventModel;
  try {
    event = await events.find(eventId);
  } catch {
    return; // el evento ya no existe: nada que cascadear
  }

  const children = await Promise.all(
    CASCADE_TABLES.map((table) =>
      db.get<Model>(table).query(Q.where('event_id', eventId)).fetch(),
    ),
  );

  await db.write(async () => {
    for (const records of children) {
      for (const record of records) {
        const action = cascadeActionFor(record._raw._status);
        if (action === 'destroy') await record.destroyPermanently();
        else if (action === 'tombstone') await record.markAsDeleted();
      }
    }
    const action = cascadeActionFor(event._raw._status);
    if (action === 'destroy') await event.destroyPermanently();
    else if (action === 'tombstone') await event.markAsDeleted();
  });
}
