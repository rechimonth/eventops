// HITO 85: conflictos de pull visibles.
//
// WatermelonDB resuelve los conflictos de pull por columna: cuando un registro
// tiene cambios locales sin subir y además llega una versión remota, gana la
// columna cambiada localmente y la fila queda "sucia" para empujarse en la misma
// corrida (ver sync/impl/helpers.js#resolveConflict). Eso es correcto, pero hasta
// ahora era invisible: el organizador editaba el mismo registro desde dos
// dispositivos y la app fusionaba sin avisar qué edición local prevaleció.
//
// Acá se captura cada fusión real (tabla + id + columnas locales que ganaron) a
// través del hook `conflictResolver` de `synchronize`, se resume para la UI y se
// persiste un resumen acotado. Nunca se guardan valores: sólo tabla, id y nombres
// de columna, así que no se filtran PII ni campos cifrados.

import AsyncStorage from '@react-native-async-storage/async-storage';

export const CONFLICTS_KEY = '@eventops/sync-conflicts';
/** Tope de filas detalladas que se persisten/muestran; `total` cuenta todas. */
export const MAX_CONFLICT_ITEMS = 50;

export interface ConflictItem {
  table: string;
  id: string;
  columns: string[];
}

export interface ConflictSummary {
  total: number;
  byTable: Record<string, number>;
  items: ConflictItem[];
}

export const EMPTY_CONFLICT_SUMMARY: ConflictSummary = { total: 0, byTable: {}, items: [] };

function changedColumns(changed: unknown): string[] {
  if (typeof changed !== 'string') return [];
  return changed
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * ¿El registro local entra en conflicto? WatermelonDB sólo lo registra como
 * conflicto cuando `_changed` no está vacío (había columnas locales sin subir).
 * Se replica esa condición en vez de inventar otra.
 */
function isConflict(local: unknown): boolean {
  if (!local || typeof local !== 'object') return false;
  const status = (local as { _status?: unknown })._status;
  if (status !== 'created' && status !== 'updated') return false;
  return changedColumns((local as { _changed?: unknown })._changed).length > 0;
}

export interface ConflictCollector {
  /** Se llama por cada actualización local resuelta dentro del pull. */
  resolve(table: string, local: unknown): void;
  summary(): ConflictSummary;
}

export function createConflictCollector(): ConflictCollector {
  const items: ConflictItem[] = [];
  let total = 0;
  const byTable: Record<string, number> = {};

  return {
    resolve(table, local) {
      if (!isConflict(local)) return;
      const row = local as { id?: unknown; _changed?: unknown };
      const id = typeof row.id === 'string' || typeof row.id === 'number' ? String(row.id) : '';
      total += 1;
      byTable[table] = (byTable[table] ?? 0) + 1;
      if (items.length < MAX_CONFLICT_ITEMS) {
        items.push({ table, id, columns: changedColumns(row._changed) });
      }
    },
    summary() {
      return {
        total,
        byTable: { ...byTable },
        items: items.map((it) => ({ ...it, columns: it.columns.slice() })),
      };
    },
  };
}

function nonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/**
 * Normaliza un resumen leído de disco/JSON. Un valor corrupto o incompleto se
 * trata como "sin conflictos": el semáforo no debe mostrar cifras inventadas.
 */
export function normalizeConflictSummary(raw: unknown): ConflictSummary {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_CONFLICT_SUMMARY };
  const obj = raw as { total?: unknown; byTable?: unknown; items?: unknown };

  const byTable: Record<string, number> = {};
  if (obj.byTable && typeof obj.byTable === 'object') {
    for (const [table, count] of Object.entries(obj.byTable as Record<string, unknown>)) {
      if (typeof table !== 'string' || table === '') continue;
      const c = nonNegativeInt(count);
      if (c > 0) byTable[table] = c;
    }
  }

  const items: ConflictItem[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items.slice(0, MAX_CONFLICT_ITEMS)) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as { table?: unknown; id?: unknown; columns?: unknown };
      if (typeof e.table !== 'string' || e.table === '') continue;
      const columns = Array.isArray(e.columns)
        ? e.columns.filter((c): c is string => typeof c === 'string' && c !== '')
        : [];
      items.push({
        table: e.table,
        id: typeof e.id === 'string' ? e.id : '',
        columns,
      });
    }
  }

  return { total: nonNegativeInt(obj.total), byTable, items };
}

/** Texto corto para el semáforo; cadena vacía si no hubo conflictos. */
export function formatConflictSummary(summary: ConflictSummary | null | undefined): string {
  const s = normalizeConflictSummary(summary);
  if (s.total <= 0) return '';
  const detail = Object.keys(s.byTable)
    .sort()
    .map((t) => `${t} (${s.byTable[t]})`)
    .join(', ');
  return `${s.total} ${s.total === 1 ? 'conflicto resuelto' : 'conflictos resueltos'}${detail ? `: ${detail}` : ''}`;
}

/** Lee el último resumen persistido, o `null` si no hay/no se puede leer. */
export async function readConflicts(): Promise<ConflictSummary | null> {
  try {
    const raw = await AsyncStorage.getItem(CONFLICTS_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    const summary = normalizeConflictSummary(parsed);
    return summary.total > 0 ? summary : null;
  } catch {
    return null;
  }
}

/** Persiste el último resumen de conflictos (informativo; nunca lanza). */
export async function recordConflicts(summary: ConflictSummary): Promise<void> {
  const normalized = normalizeConflictSummary(summary);
  if (normalized.total <= 0) return;
  try {
    await AsyncStorage.setItem(CONFLICTS_KEY, JSON.stringify(normalized));
  } catch {
    // La visibilidad de conflictos es informativa: un fallo de disco no rompe el sync.
  }
}
