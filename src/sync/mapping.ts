// Conversión pura entre filas de Supabase (timestamptz como ISO string) y
// registros crudos de WatermelonDB (timestamptz como epoch ms numérico).
//
// Sin imports de React Native ni WatermelonDB: se testea en CI sin motor nativo.
// El espejo de columnas está declarado acá y un test lo contrasta contra
// watermelonSchema para detectar desincronización.

// HITO 54: el borde de la base local. Al traer (`remoteToLocal`) las columnas
// con PII se sellan para guardarse cifradas; al empujar (`localToRemote`) se
// abren, porque Postgres guarda texto plano y RLS protege el acceso.

import { openRow, sealRow } from '../db/fieldCrypto';
import { normalizeTaxRate } from '../logistics/budget';
export { normalizeTaxRate } from '../logistics/budget';

export const SYNC_TABLES = [
  'events',
  'guests',
  'providers',
  'budget_items',
  'timeline_nodes',
  'audit_logs',
  'payments',
] as const;

export type SyncTable = (typeof SYNC_TABLES)[number];

// Columnas por tabla: exactamente las del esquema local (schema v6).
export const TABLE_COLUMNS: Record<SyncTable, readonly string[]> = {
  events: [
    'id', 'owner_id', 'name', 'event_date', 'venue', 'venue_lat', 'venue_lng',
    'mode', 'guest_count', 'is_deleted', 'last_write_at', 'last_writer',
    'created_at', 'updated_at',
  ],
  guests: [
    'id', 'event_id', 'full_name', 'phone', 'invite_slug', 'rsvp_status',
    'dietary', 'table_id', 'source', 'is_deleted', 'last_write_at',
    'last_writer', 'created_at', 'updated_at',
  ],
  providers: [
    'id', 'event_id', 'category', 'name', 'phone', 'status', 'scheduled_at',
    'duration_min', 'depends_on', 'qr_token', 'is_deleted', 'last_write_at',
    'last_writer', 'created_at', 'updated_at',
  ],
  budget_items: [
    'id', 'event_id', 'concept', 'amount', 'tax_rate', 'is_deleted',
    'last_write_at', 'last_writer', 'created_at', 'updated_at',
  ],
  timeline_nodes: [
    'id', 'event_id', 'provider_id', 'title', 'starts_at', 'ends_at',
    'sort_order', 'is_deleted', 'last_write_at', 'last_writer',
    'created_at', 'updated_at',
  ],
  audit_logs: [
    'id', 'event_id', 'actor', 'action', 'entity', 'entity_id', 'diff',
    'created_at', 'updated_at',
  ],
  // Pull-only: espejo de la vista public.payments (0026). Sin is_deleted ni
  // last_write_at: los cobros no se editan ni se borran desde la app.
  payments: [
    'id', 'event_id', 'status', 'status_detail', 'amount', 'currency',
    'mp_last_updated', 'received_at', 'updated_at',
  ],
};

// Columnas timestamptz en Supabase que localmente son epoch ms (number).
export const DATE_COLUMNS: ReadonlySet<string> = new Set([
  'event_date',
  'scheduled_at',
  'starts_at',
  'ends_at',
  'created_at',
  'updated_at',
  'last_write_at',
  'mp_last_updated',
  'received_at',
]);

// Columnas numéricas que no son fechas (numeric/int/double).
export const NUMBER_COLUMNS: ReadonlySet<string> = new Set([
  'venue_lat',
  'venue_lng',
  'guest_count',
  'duration_min',
  'amount',
  'tax_rate',
  'sort_order',
]);

export const BOOLEAN_COLUMNS: ReadonlySet<string> = new Set(['is_deleted']);

// Columnas jsonb en Supabase. WatermelonDB solo guarda string/number/boolean,
// así que la bitácora guarda su `diff` como texto JSON.
export const JSON_COLUMNS: ReadonlySet<string> = new Set(['diff']);

// Contrato de nulabilidad local: las columnas que el esquema WatermelonDB marca
// `isOptional` (se entregan como `null` con la clave presente, no ausente). Se
// declara acá —como TABLE_COLUMNS— para que el guard de paridad remoto
// (`supabase/tests/sync_two_users.mjs`) lo contraste contra `is_nullable` del
// servidor sin importar WatermelonDB; `mapping.test.ts` lo coteja contra el
// esquema real para que no se desincronice.
export const LOCAL_OPTIONAL_COLUMNS: Record<SyncTable, readonly string[]> = {
  events: ['venue', 'venue_lat', 'venue_lng', 'last_writer'],
  guests: ['phone', 'invite_slug', 'dietary', 'table_id', 'source', 'last_writer'],
  providers: ['phone', 'scheduled_at', 'depends_on', 'last_writer'],
  budget_items: ['last_writer'],
  timeline_nodes: ['provider_id', 'last_writer'],
  audit_logs: ['event_id', 'diff'],
  payments: ['event_id', 'status_detail', 'currency'],
};

// Columnas que el push omite cuando el valor local es null, delegando en el
// DEFAULT del servidor. Sólo aplica a columnas opcionales localmente cuyo
// servidor sabe generarlas: enviar el null explícito violaría el NOT NULL
// (23502) aunque el DEFAULT exista. El guard de paridad exige que cada una
// tenga un DEFAULT remoto, así que la omisión no deja la columna sin valor.
export const PUSH_OMITS_WHEN_NULL: ReadonlySet<string> = new Set(['invite_slug']);

// Contrato de nulabilidad en la dirección PULL (HITO 105). Una columna que el
// modelo local exige (no está en LOCAL_OPTIONAL_COLUMNS) y que el servidor
// admite nula llega al pull como `null`, y WatermelonDB rechaza asignar `null`
// a una columna requerida: la fila nunca aparece en el dispositivo, sin error
// visible. La única excepción admitida es una columna que `remoteToLocal`
// compensa para que el null no llegue a la fila local; se declara acá y el guard
// de paridad remoto exige que toda columna requerida localmente y anulable en el
// servidor esté listada. `mapping.test.ts` prueba que la compensación ocurre.
export const PULL_TOLERATES_NULL: Record<SyncTable, readonly string[]> = {
  events: [],
  guests: [],
  providers: [],
  budget_items: [],
  timeline_nodes: [],
  // `created_at` es anulable a propósito (append-only, escrito por trigger) y
  // `remoteToLocal` lo rellena con `updated_at`.
  audit_logs: ['created_at'],
  payments: [],
};

export type RawRow = Record<string, unknown>;

export interface TableChanges {
  created: RawRow[];
  updated: RawRow[];
  deleted: string[];
}

/** ISO/timestamptz -> epoch ms. Acepta ya un número (idempotente). */
export function isoToMs(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? null : ms;
}

/** epoch ms (o ISO) -> ISO string para Postgres. */
export function msToIso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function coerce(column: string, value: unknown): unknown {
  if (JSON_COLUMNS.has(column)) {
    if (value === null || value === undefined) return null;
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  if (DATE_COLUMNS.has(column)) return isoToMs(value);
  if (BOOLEAN_COLUMNS.has(column)) return value === null || value === undefined ? false : Boolean(value);
  if (NUMBER_COLUMNS.has(column)) return value === null || value === undefined ? null : Number(value);
  return value;
}

/** Fila remota -> registro local crudo (solo columnas conocidas). */
export function remoteToLocal(table: SyncTable, row: RawRow): RawRow {
  const out: RawRow = {};
  for (const column of TABLE_COLUMNS[table]) {
    if (!(column in row)) continue;
    if (column === 'id') out[column] = row[column];
    else if (table === 'budget_items' && column === 'tax_rate') out[column] = normalizeTaxRate(row[column]);
    else out[column] = coerce(column, row[column]);
  }
  // `audit_logs.created_at` es nullable en Postgres y WatermelonDB exige number
  // en sus columnas de fecha: una fila sin created_at usaría el reloj de pull.
  if (table === 'audit_logs') {
    if (out.updated_at === null || out.updated_at === undefined) {
      out.updated_at = out.created_at ?? 0;
    }
    if (out.created_at === null || out.created_at === undefined) {
      out.created_at = out.updated_at;
    }
  }
  // HITO 54: lo que se guarda en el dispositivo va sellado. Sin llave
  // instalada (mocks/web) `sealRow` es identidad.
  return sealRow(table, out);
}

export interface PushClock {
  now?: string; // ISO del push: solo sella `updated_at` (cursor del servidor)
  writer?: string; // auth.uid() para last_writer
}

/** Registro local crudo -> fila remota para upsert (solo columnas conocidas). */
export function localToRemote(table: SyncTable, row: RawRow, clock: PushClock = {}): RawRow {
  // HITO 54: el registro local puede venir sellado; Postgres espera plano.
  const plain = openRow(table, row);
  const out: RawRow = {};
  for (const column of TABLE_COLUMNS[table]) {
    if (!(column in plain)) continue;
    // HITO 104: un null local en una columna que el servidor sabe generar se
    // omite para que aplique su DEFAULT. Mandarla como NULL explícito rompería
    // el NOT NULL (23502) y la fila quedaría en cuarentena aunque el servidor
    // pudiera resolverla solo (invite_slug, DEFAULT en 0009).
    if (
      PUSH_OMITS_WHEN_NULL.has(column) &&
      (plain[column] === null || plain[column] === undefined)
    ) {
      continue;
    }
    if (column === 'id') {
      out.id = plain[column];
    } else if (JSON_COLUMNS.has(column)) {
      out[column] =
        typeof plain[column] === 'string' ? JSON.parse(plain[column] as string) : plain[column];
    } else if (DATE_COLUMNS.has(column)) {
      out[column] = msToIso(plain[column]);
    } else if (table === 'budget_items' && column === 'tax_rate') {
      out[column] = normalizeTaxRate(plain[column]);
    } else {
      out[column] = coerce(column, plain[column]);
    }
  }
  // Solo se agregan columnas que la tabla realmente espeja: las pull-only
  // (`audit_logs`, `payments`) no tienen reloj LWW ni autor de escritura, y
  // inventarlos hacía que un upsert contra su vista fallara por columna
  // inexistente en vez de por falta de privilegio.
  const columns = TABLE_COLUMNS[table];
  if (clock.now && columns.includes('updated_at')) {
    out.updated_at = clock.now;
    // `last_write_at` es el reloj de EDICIÓN (LWW), no el de push: se conserva
    // el que puso el repositorio al escribir. Pisarlo con el reloj del push
    // hacía que una edición offline vieja ganara por sincronizar más tarde.
    if (columns.includes('last_write_at') && (out.last_write_at === undefined || out.last_write_at === null)) {
      out.last_write_at = clock.now;
    }
  }
  if (clock.writer !== undefined && columns.includes('last_writer')) out.last_writer = clock.writer;
  return out;
}

/**
 * Particiona filas remotas en created/updated/deleted para el pull de
 * WatermelonDB. Los tombstones (`is_deleted`) viajan como ids en `deleted`;
 * el resto se separa según exista o no localmente.
 *
 * `locallyDeletedIds` son los ids que este dispositivo borró y todavía no
 * propagó. WatermelonDB no los devuelve en `query().fetchIds()` y, si el pull
 * los envía como `created`, destruye el borrado local y recrea la fila
 * (resurrección silenciosa: el usuario borra y el registro reaparece). Por eso
 * una fila remota viva con borrado local pendiente se omite; el push posterior
 * propaga el borrado.
 *
 * Política de conflicto: el borrado local gana sobre una edición remota
 * concurrente (delete-wins), igual que para los tombstones remotos. La
 * alternativa —recrear la fila— es justamente el defecto que esto corrige.
 */
export function splitRemoteRows(
  table: SyncTable,
  rows: RawRow[],
  localIds: ReadonlySet<string>,
  locallyDeletedIds: ReadonlySet<string> = new Set(),
): TableChanges {
  const created: RawRow[] = [];
  const updated: RawRow[] = [];
  const deleted: string[] = [];
  for (const row of rows) {
    const id = String(row.id);
    if (row.is_deleted) {
      deleted.push(id);
      continue;
    }
    if (locallyDeletedIds.has(id)) continue;
    const local = remoteToLocal(table, row);
    if (localIds.has(id)) updated.push(local);
    else created.push(local);
  }
  return { created, updated, deleted };
}

/** Mayor `updated_at` (epoch ms) de un conjunto de filas remotas. */
export function maxUpdatedAtMs(rows: RawRow[]): number {
  let max = 0;
  for (const row of rows) {
    const ms = isoToMs(row.updated_at ?? row.last_write_at);
    if (ms !== null && ms > max) max = ms;
  }
  return max;
}
