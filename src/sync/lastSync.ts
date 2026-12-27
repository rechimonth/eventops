// HITO 84: frescura visible de la sincronización.
//
// El semáforo decía el estado *actual* (sincronizado / offline / error) pero no
// *cuándo* se sincronizó por última vez. En una app offline-first eso importa:
// "🟢 Sincronizado" puede ser cierto con un pull de hace horas si no hubo red.
// Acá se persiste el instante del último pull completo exitoso y se formatea
// para la UI. Es puramente informativo: si no se puede leer/escribir el reloj,
// el sync sigue funcionando (nunca lanza).

import AsyncStorage from '@react-native-async-storage/async-storage';

export const LAST_SYNC_KEY = '@eventops/last-sync-at';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Normaliza un timestamp guardado a ms válidos (entero > 0) o `null`.
 * Un valor corrupto/ausente se trata como "nunca": mejor decir la verdad que
 * mostrar una fecha inventada.
 */
export function parseLastSyncAt(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const ms = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.floor(ms);
}

/**
 * Texto relativo para la UI. `nowMs` se inyecta para poder testearlo.
 * - sin registro           -> "sin sincronizar todavía"
 * - reloj adelantado/futuro -> "recién" (no se anuncia una frescura falsa)
 * - < 1 min                 -> "hace unos segundos"
 */
export function formatLastSync(lastMs: number | null, nowMs: number): string {
  const at = parseLastSyncAt(lastMs);
  if (at === null) return 'sin sincronizar todavía';

  const delta = nowMs - at;
  if (delta < 0) return 'recién';
  if (delta < MINUTE_MS) return 'hace unos segundos';

  const minutes = Math.floor(delta / MINUTE_MS);
  if (minutes < 60) return `hace ${minutes} min`;

  const hours = Math.floor(delta / HOUR_MS);
  if (hours < 24) return `hace ${hours} h`;

  const days = Math.floor(delta / DAY_MS);
  return `hace ${days} d`;
}

/** Lee el último pull exitoso persistido, o `null` si no hay/todavía no se puede. */
export async function readLastSyncAt(): Promise<number | null> {
  try {
    return parseLastSyncAt(await AsyncStorage.getItem(LAST_SYNC_KEY));
  } catch {
    return null;
  }
}

/** Persiste el instante del último pull completo exitoso. */
export async function recordLastSyncAt(ms: number = Date.now()): Promise<void> {
  const value = parseLastSyncAt(ms);
  if (value === null) return;
  try {
    await AsyncStorage.setItem(LAST_SYNC_KEY, String(value));
  } catch {
    // La frescura es informativa; un fallo de disco no debe romper el sync.
  }
}
