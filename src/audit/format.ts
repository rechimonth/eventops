// Presentación pura de la bitácora (HITO 41). Sin React ni WatermelonDB: la UI
// solo cablea y el formato se prueba en CI.

export interface AuditLineInput {
  actor?: string | null;
  action?: string | null;
  entity?: string | null;
  entityId?: string | null;
  at?: Date | null;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/** Fecha local en `YYYY-MM-DD HH:mm` (la que espera quien mira el teléfono). */
export function formatAuditTime(date: Date): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Los ids son UUID: alcanza con el prefijo para reconocerlos de un vistazo. */
export function shortId(id?: string | null): string {
  if (!id) return '—';
  const trimmed = String(id).trim();
  return trimmed.length > 8 ? trimmed.slice(0, 8) : trimmed;
}

export function formatAuditLine(row: AuditLineInput): string {
  const when = row.at ? formatAuditTime(row.at) : '—';
  const action = row.action ?? '?';
  const entity = row.entity ?? '?';
  return `${when} · ${shortId(row.actor)} · ${action} ${entity}:${shortId(row.entityId)}`;
}
