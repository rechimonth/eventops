// HITO 23: pull paginado.
//
// PostgREST (el que expone Supabase) devuelve como máximo `db-max-rows` filas
// por request (1000 por defecto) y, sin `ORDER BY`, el recorte es arbitrario.
// El pull hacía `select('*')` sin paginar: con más de 1000 filas por tabla la
// respuesta llegaba truncada y el cursor avanzaba al `updated_at` máximo de esa
// página, así que las filas que quedaron fuera no se volvían a pedir nunca
// (pérdida silenciosa y permanente en el espejo local).
//
// HITO 108: la página se pide por CURSOR (keyset), no por offset.
//
// Con `range(from, to)` la página se define por POSICIÓN sobre el orden
// (updated_at, id). Si una fila ya leída se actualiza entre dos páginas, ese
// orden la manda al final y todas las que estaban detrás corren un lugar hacia
// atrás: la fila que quedó en el borde no se pide nunca. Y como su `updated_at`
// es anterior al cursor nuevo (`cursor - 5 min`), la ventana de solape tampoco
// la recupera: la fila desaparece del espejo local en silencio.
//
// Pedir "lo que sigue estrictamente después de (updated_at, id) de la última
// fila leída" hace que una fila que se mueve se vuelva a leer al final de la
// misma pasada (idempotente) en vez de saltarse. También deja de importar el
// tope de filas del servidor: la página siguiente arranca en el cursor, no en
// un offset que dependa de cuántas filas se recibieron.

import { isoToMs, type RawRow } from './mapping';

export const PULL_PAGE_SIZE = 500;
export const MAX_PULL_PAGES = 20000;

/** Última fila leída: el pull continúa estrictamente después de este par. */
export interface PullKeysetCursor {
  /** `updated_at` exactamente como lo devolvió el servidor, normalizado a `…Z`. */
  updatedAt: string;
  id: string;
}

export interface PullPageRequest {
  /** Filas a pedir; la página arranca siempre en el cursor, nunca en un offset. */
  limit: number;
  sinceMs: number;
  /** `null` en la primera página. */
  after: PullKeysetCursor | null;
}

export type PullPageSource = (table: string, request: PullPageRequest) => Promise<RawRow[]>;

/**
 * `updated_at` en la forma que acepta un filtro de PostgREST, con la MISMA
 * precisión con la que vino: Postgres guarda microsegundos (`…123456`) y
 * truncarlos a milisegundos haría que `updated_at > cursor` volviera a incluir
 * la última fila leída (el pull no avanzaría nunca). Además el offset `+00:00`
 * se decodifica como espacio dentro de un query string, así que se normaliza a
 * `Z`.
 *
 * Acepta las dos formas en que el valor puede llegar: ISO 8601 de PostgREST
 * (`2024-01-01T00:00:00.123456+00:00`) y el texto de Postgres
 * (`2024-01-01 00:00:00.123456+00`). PostgREST serializa en UTC, que es la rama
 * exacta; una zona distinta se convierte con `Date` (milisegundos): puede
 * repetir la fila del borde, nunca perderla.
 *
 * Un `Date` de JavaScript NO se acepta a propósito: ya perdió los microsegundos,
 * así que usarlo como cursor repite la fila del borde en cada página y, cuando
 * esa fila es la última, el pull no avanza (livelock). Mejor fallar con el
 * mensaje del paginador que quedar en un bucle silencioso.
 */
export function toSeekTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const utc =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?)(?:Z|[+-]00(?::?00)?)$/.exec(trimmed);
  if (utc) return `${utc[1]}T${utc[2]}Z`;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Cursor de una fila. Usa `updated_at` y no `last_write_at`: el orden del
 * servidor es por `updated_at`, y un cursor armado con otra columna no coincide
 * con el `ORDER BY` (saltaría o repetiría filas).
 */
export function keysetOf(row: RawRow | undefined): PullKeysetCursor | null {
  if (!row) return null;
  const updatedAt = toSeekTimestamp(row.updated_at);
  const id = row.id;
  if (!updatedAt || typeof id !== 'string' || id.length === 0) return null;
  return { updatedAt, id };
}

/**
 * Filtro PostgREST de "estrictamente después de (updated_at, id)". El `and`
 * anidado desempata por `id` cuando dos filas comparten `updated_at`; sin él,
 * un empate en el borde de la página repetiría o saltearía filas.
 */
export function seekFilter(after: PullKeysetCursor): string {
  return `updated_at.gt.${after.updatedAt},and(updated_at.eq.${after.updatedAt},id.gt.${after.id})`;
}

export interface PagedPull {
  rows: RawRow[];
  pages: number;
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Lee una tabla completa página por página, continuando siempre desde la
 * última fila leída. Termina en la primera página vacía (no en la primera
 * "corta"), porque un tope del servidor menor que `pageSize` devolvería páginas
 * cortas sin haber llegado al final.
 */
export async function pullTablePaged(
  table: string,
  source: PullPageSource,
  options: { sinceMs?: number; pageSize?: number; maxPages?: number } = {},
): Promise<PagedPull> {
  const pageSize = positive(options.pageSize, PULL_PAGE_SIZE);
  const maxPages = positive(options.maxPages, MAX_PULL_PAGES);
  const sinceMs =
    typeof options.sinceMs === 'number' && Number.isFinite(options.sinceMs)
      ? options.sinceMs
      : 0;

  const rows: RawRow[] = [];
  let pages = 0;
  let after: PullKeysetCursor | null = null;

  for (;;) {
    if (pages >= maxPages) {
      throw new Error(
        `pull de ${table}: superó ${maxPages} páginas (la fuente no avanza el cursor)`,
      );
    }
    const page = await source(table, { limit: pageSize, sinceMs, after });
    if (page.length === 0) break;
    rows.push(...page);
    pages += 1;

    // Sin cursor la página siguiente repetiría la misma fila para siempre, así
    // que una fila sin `(updated_at, id)` usables se reporta en vez de cortar el
    // pull en silencio (el resto de la tabla quedaría sin traer).
    const next = keysetOf(page[page.length - 1]);
    if (!next) {
      throw new Error(
        `pull de ${table}: la última fila de la página no tiene (updated_at, id) usables como cursor`,
      );
    }
    if (after && next.updatedAt === after.updatedAt && next.id === after.id) {
      throw new Error(`pull de ${table}: la fuente no avanza el cursor (sigue en ${next.id})`);
    }
    after = next;
  }

  return { rows, pages };
}

/**
 * Subconjunto del query builder de supabase-js que usa el pull. Se declara
 * aparte para poder probar la forma exacta de la consulta (orden + rango) sin
 * red ni base de datos.
 */
export interface PullQueryBuilder {
  gte(column: string, value: string): PullQueryBuilder;
  or(filter: string): PullQueryBuilder;
  order(column: string, options: { ascending: boolean }): PullQueryBuilder;
  range(from: number, to: number): PromiseLike<{ data: RawRow[] | null; error: unknown }>;
}

export interface PullTableQuery {
  select(columns: string): PullQueryBuilder;
}

/**
 * Fuente de páginas sobre un cliente tipo Supabase/PostgREST. Ordena por
 * (updated_at, id) — sin `ORDER BY` el recorte del servidor es arbitrario —,
 * acota la ventana con `since` y, a partir de la segunda página, pide
 * estrictamente lo que sigue después del cursor keyset.
 */
export function makePullPageSource(
  queryFor: (table: string) => PullTableQuery,
): PullPageSource {
  return async (table, { limit, sinceMs, after }) => {
    let query = queryFor(table).select('*');
    if (sinceMs > 0) query = query.gte('updated_at', new Date(sinceMs).toISOString());
    if (after) query = query.or(seekFilter(after));
    const { data, error } = await query
      .order('updated_at', { ascending: true })
      .order('id', { ascending: true })
      .range(0, Math.max(0, limit - 1));
    if (error) throw error;
    return (data ?? []) as RawRow[];
  };
}

/**
 * `updated_at` máximo de las filas, acotado al inicio del pull: una fila escrita
 * mientras el pull ya estaba en curso puede quedar detrás del cursor, así
 * que el cursor no debe pasar de `pullStartedAtMs`; el próximo pull la relee
 * (junto con la ventana de solape de cursor.ts).
 */
export function cappedMaxUpdatedAtMs(rows: RawRow[], pullStartedAtMs: number): number {
  let max = 0;
  for (const row of rows) {
    const ms = isoToMs(row.updated_at ?? row.last_write_at);
    if (ms !== null && ms > max) max = ms;
  }
  if (!Number.isFinite(pullStartedAtMs)) return max;
  return Math.min(max, pullStartedAtMs);
}
