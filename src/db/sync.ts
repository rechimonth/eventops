// Sync offline-first: WatermelonDB <-> Supabase.
// Estrategia de conflictos: Last-Write-Wins por last_write_at + last_writer.
// Caso: A elimina offline, B edita online => gana el timestamp mayor; el delete
// se modela como tombstone con last_write_at para no resucitar filas.

import {
  localToRemote,
  maxUpdatedAtMs,
  remoteToLocal,
  type RawRow,
  type SyncTable,
} from '../sync/mapping';
import { pullSinceMs } from '../sync/cursor';
import { pullTablePaged, type PullPageRequest, type PullPageSource } from '../sync/pullPager';

export interface SyncRecord {
  id: string;
  last_write_at: number;
  last_writer?: string;
  deleted?: boolean;
  [key: string]: unknown;
}

export function resolveConflict(local: SyncRecord, remote: SyncRecord): 'local' | 'remote' {
  if (local.last_write_at !== remote.last_write_at) {
    return local.last_write_at > remote.last_write_at ? 'local' : 'remote';
  }
  // Empate: si hay un tombstone, gana el borrado (la fila no resucita).
  if (local.deleted && !remote.deleted) return 'local';
  if (remote.deleted && !local.deleted) return 'remote';
  return 'local';
}

// Cliente mínimo inyectable (Supabase real o fake en tests).
// HITO 108: la página se identifica por cursor keyset (`after` + `limit`), no
// por offset; ver `pullPager.ts`.
export type SelectPageOptions = PullPageRequest;

export interface SyncClient {
  from(table: string): {
    select(
      columns: string,
      page?: SelectPageOptions,
    ): Promise<{ data: RawRow[] | null; error: unknown }>;
    upsert(rows: RawRow[] | RawRow): Promise<{ error: unknown }>;
  };
}

export interface PushPullOptions {
  since?: number; // epoch ms: cursor del pull
  overlapMs?: number; // ventana de solape para cubrir commits fuera de orden
  now?: string; // ISO para updated_at/last_write_at al empujar
  writer?: string; // auth.uid() para last_writer
}

export interface PushPullResult {
  pulled: RawRow[]; // filas remotas nuevas/actualizadas ya convertidas a formato local
  pushed: number;
  remote: number; // total de filas remotas leídas
}

function parseClock(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value === null || value === undefined) return 0;
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Sincronización bidireccional de una tabla: lee lo remoto, decide por LWW qué
 * filas locales empujar (upsert) y devuelve las filas remotas a aplicar local.
 * Nunca borra: los tombstones viajan como `is_deleted = true`.
 */
export async function pushPull(
  client: SyncClient,
  table: SyncTable,
  localRows: SyncRecord[],
  options: PushPullOptions = {},
): Promise<PushPullResult> {
  // HITO 23: se pagina igual que el camino real (syncEngine) para que el tope
  // de filas por request de PostgREST no trunque la lectura remota.
  const source: PullPageSource = async (name, request) => {
    const { data, error } = await client.from(name).select('*', request);
    if (error) throw error;
    return (data ?? []) as RawRow[];
  };
  const { rows: remoteRows } = await pullTablePaged(table, source);
  const remoteById = new Map(remoteRows.map((r) => [String(r.id), r]));

  const toPush: SyncRecord[] = [];
  for (const local of localRows) {
    const remote = remoteById.get(local.id);
    if (!remote) {
      toPush.push(local);
      continue;
    }
    const winner = resolveConflict(
      { id: local.id, last_write_at: Number(local.last_write_at) || 0, deleted: local.deleted },
      {
        id: local.id,
        last_write_at: parseClock(remote.last_write_at ?? remote.updated_at),
        deleted: Boolean(remote.is_deleted),
      },
    );
    if (winner === 'local') toPush.push(local);
  }

  // Cursor con ventana de solape: se relee `cursor - overlap` para recuperar
  // filas que commitearon fuera de orden (ver src/sync/cursor.ts). En el primer
  // sync (`since <= 0`) se trae todo.
  const since = options.since ?? 0;
  const windowStart = pullSinceMs(since, options.overlapMs);
  const pulled = remoteRows
    .filter((r) => since <= 0 || maxUpdatedAtMs([r]) > windowStart)
    .map((r) => remoteToLocal(table, r));

  if (toPush.length > 0) {
    const payload = toPush.map((r) =>
      localToRemote(table, r, { now: options.now, writer: options.writer }),
    );
    const { error: pushError } = await client.from(table).upsert(payload);
    if (pushError) throw pushError;
  }

  return { pulled, pushed: toPush.length, remote: remoteRows.length };
}
