// HITO 90: papelera de hijos de un evento.
//
// El evento raíz ya se podía restaurar (HITO 88). El borrado POR FILA que la UI
// expone en cada lista (`guests`, `providers`, `budget_items`,
// `timeline_nodes`) seguía sin vuelta atrás: el dispositivo destruye su copia
// local al empujar el tombstone, así que la lista de borrados vive en el
// servidor. Este módulo es puro (sin React ni red) para verificar parseo,
// validación de tabla e id y mensajes en CI; el transporte vive en
// `childTrashClient` y el SQL en la migración 0030.

import { classifySyncError } from '../sync/syncErrors';
import { formatLastSync } from '../sync/lastSync';
import { isUuid, TRASH_ERROR_TEXT, type TrashErrorCode } from './trash';

/** Filas por tabla en la papelera de hijos. */
export const CHILD_TRASH_LIMIT = 50;

/**
 * Lista blanca de tablas hijas. Coincide con la de `restore_child` (0030) y con
 * la cascada de 0028: si el cliente manda otra cosa, no llega al servidor.
 */
export const RESTORABLE_CHILD_TABLES = [
  'guests',
  'providers',
  'budget_items',
  'timeline_nodes',
] as const;

export type RestorableChildTable = (typeof RESTORABLE_CHILD_TABLES)[number];

export const CHILD_TABLE_LABEL: Record<RestorableChildTable, string> = {
  guests: 'Invitados',
  providers: 'Proveedores',
  budget_items: 'Presupuesto',
  timeline_nodes: 'Cronograma',
};

/** Columna que identifica la fila para el organizador. */
export const CHILD_LABEL_COLUMN: Record<RestorableChildTable, string> = {
  guests: 'full_name',
  providers: 'name',
  budget_items: 'concept',
  timeline_nodes: 'title',
};

const CHILD_SINGULAR: Record<RestorableChildTable, string> = {
  guests: 'Invitado',
  providers: 'Proveedor',
  budget_items: 'Ítem de presupuesto',
  timeline_nodes: 'Nodo del cronograma',
};

const CHILD_PLURAL: Record<RestorableChildTable, string> = {
  guests: 'invitados',
  providers: 'proveedores',
  budget_items: 'ítems de presupuesto',
  timeline_nodes: 'nodos del cronograma',
};

export function isRestorableChildTable(value: unknown): value is RestorableChildTable {
  return (
    typeof value === 'string' &&
    (RESTORABLE_CHILD_TABLES as readonly string[]).includes(value)
  );
}

export type ChildTrashErrorCode = TrashErrorCode | 'invalid_table';

export const CHILD_TRASH_ERROR_TEXT: Record<ChildTrashErrorCode, string> = {
  ...TRASH_ERROR_TEXT,
  invalid_id: 'El registro no es válido.',
  forbidden: 'No tenés permiso para restaurar este registro.',
  schema: 'El servidor no tiene aplicada la migración de restauración (0030).',
  not_restorable:
    'No se restauró nada: el registro no existe, no es de este evento, su evento está borrado, o ya estaba activo.',
  invalid_table: 'Ese tipo de registro no se puede restaurar.',
};

/** Error de red/RLS -> código de la papelera de hijos. */
export function childTrashErrorOf(error: unknown): {
  code: ChildTrashErrorCode;
  message: string;
} {
  const { kind } = classifySyncError(error);
  switch (kind) {
    case 'auth':
      return { code: 'unauthorized', message: CHILD_TRASH_ERROR_TEXT.unauthorized };
    case 'forbidden':
      return { code: 'forbidden', message: CHILD_TRASH_ERROR_TEXT.forbidden };
    case 'schema':
      return { code: 'schema', message: CHILD_TRASH_ERROR_TEXT.schema };
    case 'offline':
      return { code: 'network', message: CHILD_TRASH_ERROR_TEXT.network };
    default:
      return { code: 'server', message: CHILD_TRASH_ERROR_TEXT.server };
  }
}

export interface DeletedChild {
  id: string;
  table: RestorableChildTable;
  /** Nombre visible de la fila; nunca vacío. */
  label: string;
  /** Cuándo se borró según el servidor (epoch ms). */
  deletedAt: number;
}

export type ChildTrashParseResult =
  | { ok: true; items: DeletedChild[] }
  | { ok: false; code: 'bad_response'; message: string };

function field(row: unknown, key: string): unknown {
  return row && typeof row === 'object' ? (row as Record<string, unknown>)[key] : undefined;
}

function toMs(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  }
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) || ms <= 0 ? null : ms;
}

/**
 * Filas de una tabla hija con `is_deleted = true` -> entradas de papelera.
 * Estricto: una fila sin id válido o sin reloj de borrado invalida la lista
 * entera en vez de inventar datos o descartarla en silencio.
 */
export function parseChildTrashRows(table: RestorableChildTable, raw: unknown): ChildTrashParseResult {
  if (!isRestorableChildTable(table) || !Array.isArray(raw)) {
    return { ok: false, code: 'bad_response', message: CHILD_TRASH_ERROR_TEXT.bad_response };
  }

  const labelKey = CHILD_LABEL_COLUMN[table];
  const items: DeletedChild[] = [];
  for (const row of raw) {
    const id = field(row, 'id');
    const deletedAt = toMs(field(row, 'updated_at')) ?? toMs(field(row, 'last_write_at'));
    if (!isUuid(id) || deletedAt === null) {
      return { ok: false, code: 'bad_response', message: CHILD_TRASH_ERROR_TEXT.bad_response };
    }
    const rawLabel = field(row, labelKey);
    const label =
      typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : '(sin nombre)';
    items.push({ id, table, label, deletedAt });
  }
  return { ok: true, items };
}

/** Texto de una fila: nombre y antigüedad del borrado. */
export function formatChildTrashLine(child: DeletedChild, nowMs: number): string {
  return `${child.label} · borrado ${formatLastSync(child.deletedAt, nowMs)}`;
}

export type ChildRestoreOutcome =
  | { ok: true; message: string }
  | { ok: false; code: 'not_restorable'; message: string };

/** 1 fila restaurada es éxito; 0 es un "no se pudo" honesto, no un éxito vacío. */
export function childRestoreOutcome(
  table: RestorableChildTable,
  restored: number,
): ChildRestoreOutcome {
  const singular = CHILD_SINGULAR[table] ?? 'Registro';
  if (restored > 0) {
    return {
      ok: true,
      message:
        restored === 1
          ? `${singular} restaurado. Sincronizando para recuperarlo…`
          : `${restored} ${CHILD_PLURAL[table] ?? 'registros'} restaurados. Sincronizando…`,
    };
  }
  return { ok: false, code: 'not_restorable', message: CHILD_TRASH_ERROR_TEXT.not_restorable };
}
