// Sellado de las filas que ya existían en claro (HITO 54).
//
// El cifrado por campo solo protege lo que se escribe DESPUÉS de instalar la
// llave. Un dispositivo que actualizó la app desde una versión anterior tiene
// la PII en claro en SQLite, y el pull solo reescribe las filas que cambiaron
// en el servidor. Este paso recorre la base una vez y vuelve a escribir las
// columnas sensibles a través del decorador (leer = abrir, escribir = sellar),
// sin tocar `last_write_at` (el reloj LWW) ni `updated_at` manualmente.
//
// Se ejecuta como máximo una vez por instalación (bandera en AsyncStorage). Si
// alguna fila falla, la bandera NO se escribe y el próximo arranque reintenta.

import type { Database } from '@nozbe/watermelondb';
import { fieldEncryptionEnabled, isSealed, sealColumnValue, sensitiveColumnsOf } from './fieldCrypto';

export const DB_SEALED_FLAG_KEY = '@eventops/db-sealed-v1';

/** Tablas con columnas sensibles que se recorren al sellar. */
export const SEALABLE_TABLES: readonly string[] = ['events', 'guests', 'providers', 'audit_logs'];

export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export interface SealReport {
  skipped: boolean;
  rows: number;
  failed: number;
  tables: Record<string, number>;
}

interface SealableRecord {
  _raw: Record<string, unknown> & { _status?: string };
  _setRaw(column: string, value: unknown): void;
  update(updater: (record: SealableRecord) => void): Promise<unknown>;
}

function needsSealing(table: string, raw: Record<string, unknown>): boolean {
  for (const column of sensitiveColumnsOf(table)) {
    const value = raw[column];
    if (typeof value === 'string' && value !== '' && !isSealed(value)) return true;
  }
  return false;
}

/**
 * Sella las filas existentes. Idempotente y barato cuando ya está hecho: la
 * bandera evita recorrer la base en cada arranque.
 */
export async function sealExistingRows(
  db: Database,
  options: { store: KeyValueStore; force?: boolean },
): Promise<SealReport> {
  const report: SealReport = { skipped: true, rows: 0, failed: 0, tables: {} };
  if (!fieldEncryptionEnabled()) return report;

  if (!options.force) {
    let done: string | null = null;
    try {
      done = await options.store.getItem(DB_SEALED_FLAG_KEY);
    } catch {
      done = null;
    }
    if (done === 'v1') return report;
  }

  report.skipped = false;
  for (const table of SEALABLE_TABLES) {
    const columns = sensitiveColumnsOf(table);
    if (columns.length === 0) continue;
    report.tables[table] = 0;

    const records = (await db.get(table).query().fetch()) as unknown as SealableRecord[];
    for (const record of records) {
      // WatermelonDB no devuelve tombstones en `query()`, pero el `_raw` de una
      // fila marcada como borrada no se puede actualizar: se salta por si acaso.
      if (record._raw._status === 'deleted') continue;
      if (!needsSealing(table, record._raw)) continue;
      try {
        await db.write(async () => {
          await record.update((r) => {
            // Se trabaja sobre `_raw` a propósito: los nombres de columna no
            // coinciden con las propiedades (`full_name` vs `fullName`) y acá
            // lo que importa es lo que está guardado.
            for (const column of columns) {
              const current = r._raw[column];
              if (typeof current === 'string' && current !== '' && !isSealed(current)) {
                r._setRaw(column, sealColumnValue(table, column, current));
              }
            }
          });
        });
        report.tables[table] += 1;
        report.rows += 1;
      } catch (error) {
        report.failed += 1;
        console.warn(
          `[db] no se pudo sellar ${table}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (report.failed === 0) {
    try {
      await options.store.setItem(DB_SEALED_FLAG_KEY, 'v1');
    } catch (error) {
      console.warn(
        `[db] no se pudo recordar el sellado: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return report;
}
