import { SYNC_TABLES, type SyncTable } from './mapping';

// Alcance de cada tabla sincronizada.
//
// `audit_logs` la escribe el trigger SECURITY DEFINER de Postgres (0008) y las
// políticas de 0003/0010 solo permiten SELECT. Si el cliente intentara
// empujarla, RLS rechazaría el upsert y el sync completo fallaría; por eso se
// trae por pull y nunca se empuja.

export const PULL_ONLY_TABLES = ['audit_logs'] as const;

export type PullOnlyTable = (typeof PULL_ONLY_TABLES)[number];

export function isPullOnlyTable(table: string): boolean {
  return (PULL_ONLY_TABLES as readonly string[]).includes(table);
}

export function isSyncTable(table: string): table is SyncTable {
  return (SYNC_TABLES as readonly string[]).includes(table);
}

/** Cambios locales que el push puede enviar: tablas sincronizadas y escribibles. */
export function pushableChanges<T>(changes: Record<string, T>): Array<[SyncTable, T]> {
  return Object.entries(changes)
    .filter(([table]) => isSyncTable(table) && !isPullOnlyTable(table))
    .map(([table, value]) => [table as SyncTable, value]);
}
