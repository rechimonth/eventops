// HITO 23: pull paginado.
//
// PostgREST (el que expone Supabase) devuelve como máximo `db-max-rows` filas
// por request (1000 por defecto) y, sin `ORDER BY`, el recorte es arbitrario.
// El pull hacía `select('*')` sin paginar: con más de 1000 filas por tabla la
// respuesta llegaba truncada y el cursor avanzaba al `updated_at` máximo de esa
// página, así que las filas que quedaron fuera no se volvían a pedir nunca
// (pérdida silenciosa y permanente en el espejo local).
//
// El paginador pide ventanas ordenadas por (updated_at, id) y avanza el offset
// por la cantidad de filas REALMENTE recibidas, no por el tamaño pedido: así
// sigue funcionando aunque el servidor aplique un tope menor al solicitado.

import { isoToMs, type RawRow } from './mapping';

export const PULL_PAGE_SIZE = 500;
export const MAX_PULL_PAGES = 20000;

export interface PullPageRequest {
  from: number;
  to: number;
  sinceMs: number;
}

export type PullPageSource = (table: string, request: PullPageRequest) => Promise<RawRow[]>;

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
 * Lee una tabla completa página por página. Termina en la primera página vacía
 * (no en la primera "corta"), porque un tope del servidor menor que `pageSize`
 * devolvería páginas cortas sin haber llegado al final.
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
  let from = 0;
  let pages = 0;

  for (;;) {
    if (pages >= maxPages) {
      throw new Error(
        `pull de ${table}: superó ${maxPages} páginas (la fuente no avanza el offset)`,
      );
    }
    const page = await source(table, { from, to: from + pageSize - 1, sinceMs });
    if (page.length === 0) break;
    rows.push(...page);
    pages += 1;
    from += page.length;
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
  order(column: string, options: { ascending: boolean }): PullQueryBuilder;
  range(from: number, to: number): PromiseLike<{ data: RawRow[] | null; error: unknown }>;
}

export interface PullTableQuery {
  select(columns: string): PullQueryBuilder;
}

/**
 * Fuente de páginas sobre un cliente tipo Supabase/PostgREST. Ordena por
 * (updated_at, id) — sin `ORDER BY` el recorte del servidor es arbitrario y la
 * paginación por offset no sería estable — y acota la ventana con `since`.
 */
export function makePullPageSource(
  queryFor: (table: string) => PullTableQuery,
): PullPageSource {
  return async (table, { from, to, sinceMs }) => {
    const base = queryFor(table).select('*');
    const filtered = sinceMs > 0 ? base.gte('updated_at', new Date(sinceMs).toISOString()) : base;
    const { data, error } = await filtered
      .order('updated_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to);
    if (error) throw error;
    return (data ?? []) as RawRow[];
  };
}

/**
 * `updated_at` máximo de las filas, acotado al inicio del pull: una fila escrita
 * mientras el pull ya estaba en curso puede quedar antes del offset actual, así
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
