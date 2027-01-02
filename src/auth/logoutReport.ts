// HITO 48: el cierre de sesión con drenaje final no puede ser mudo.
//
// El HITO 46 intenta enviar el trabajo pendiente antes de salir. Si lo logra,
// el logout es silencioso; si no, el usuario confirma y sale. En ambos casos el
// usuario nunca sabe qué pasó con sus cambios: cree que quedaron en el servidor
// cuando quizá siguen en el teléfono. Este módulo arma un reporte del intento y
// lo deja persistido para que la pantalla de login —la siguiente que se ve— lo
// muestre una sola vez.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { normalizeDeviceUserId, readDeviceUserId } from './deviceIdentity';

export const LOGOUT_REPORT_KEY = '@eventops/last-logout-report';

// Un reporte viejo confunde más de lo que ayuda: se descarta pasado un día.
export const REPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Lo mínimo que hace falta de un resumen para describir el drenaje. */
export interface DrainSnapshot {
  /** Cambios activos que el próximo drenaje enviaría. */
  pending: number;
  /** Registros que requieren revisión manual. */
  quarantined: number;
  /** Cierto si no se pudo leer la cola local. */
  readFailed: boolean;
}

export interface LogoutDrainReport {
  /** Momento del intento (epoch ms). */
  at: number;
  /**
   * HITO 112: dueño del trabajo descrito. El reporte cuenta cambios de la cola
   * de UNA persona; mostrárselo a otra sería filtrar datos de inquilino en una
   * pantalla sin sesión. `null` = no se pudo determinar al guardar.
   */
  owner: string | null;
  /** Cierto si hubo algo que drenar (o no se pudo verificar la cola). */
  attempted: boolean;
  /** Cierto si después del intento no quedó trabajo activo ni lectura fallida. */
  emptied: boolean;
  pendingBefore: number;
  pendingAfter: number;
  quarantined: number;
  readFailedAfter: boolean;
  tone: 'ok' | 'warn';
  /** Líneas humanas, en orden estable. */
  lines: string[];
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function toCount(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
  return n > 0 ? n : 0;
}

function snapshot(input: Partial<DrainSnapshot> = {}): DrainSnapshot {
  return {
    pending: toCount(input.pending),
    quarantined: toCount(input.quarantined),
    readFailed: Boolean(input.readFailed),
  };
}

/**
 * Describe el resultado de un drenaje final. No inventa éxito: solo es `ok`
 * cuando la cola quedó vacía y se pudo leer. La cuarentena no se drena, así que
 * se informa aparte sin convertir un cierre limpio en una alarma.
 */
export function buildLogoutReport(
  before: Partial<DrainSnapshot> = {},
  after: Partial<DrainSnapshot> = {},
  now: number = Date.now(),
  owner: string | null = null,
): LogoutDrainReport {
  const b = snapshot(before);
  const a = snapshot(after);
  const attempted = b.pending > 0 || b.readFailed;
  const emptied = a.pending === 0 && !a.readFailed;
  const tone: 'ok' | 'warn' = emptied ? 'ok' : 'warn';

  const lines: string[] = [];
  if (emptied) {
    if (b.pending > 0) {
      lines.push(
        `Se enviaron ${b.pending} ${plural(b.pending, 'cambio', 'cambios')} pendientes antes de cerrar sesión.`,
      );
    } else {
      lines.push('Se verificó la cola local antes de cerrar sesión: no había cambios sin enviar.');
    }
  } else if (a.pending > 0) {
    lines.push(
      `No se pudieron enviar ${a.pending} ${plural(a.pending, 'cambio', 'cambios')} al cerrar sesión; se reintentarán al volver a entrar.`,
    );
  } else {
    lines.push(
      'No se pudo verificar la cola local al cerrar sesión; revisá tus cambios al volver a entrar.',
    );
  }

  if (a.quarantined > 0) {
    lines.push(
      `${a.quarantined} ${plural(a.quarantined, 'registro en cuarentena requiere', 'registros en cuarentena requieren')} revisión manual.`,
    );
  }

  return {
    at: typeof now === 'number' && Number.isFinite(now) ? Math.trunc(now) : Date.now(),
    owner: normalizeDeviceUserId(owner),
    attempted,
    emptied,
    pendingBefore: b.pending,
    pendingAfter: a.pending,
    quarantined: a.quarantined,
    readFailedAfter: a.readFailed,
    tone,
    lines,
  };
}

const MAX_MESSAGE_CHARS = 300;

/**
 * Valida un valor leído de disco. Devuelve `null` ante cualquier forma
 * inesperada: un reporte corrupto no debe romper la pantalla de login.
 */
export function parseLogoutReport(raw: string | null | undefined): LogoutDrainReport | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const v = value as Record<string, unknown>;
  const at = typeof v.at === 'number' && Number.isFinite(v.at) ? Math.trunc(v.at) : NaN;
  const attempted = v.attempted === true;
  const emptied = v.emptied === true;
  const tone = v.tone === 'ok' ? 'ok' : v.tone === 'warn' ? 'warn' : null;
  const lines = Array.isArray(v.lines)
    ? v.lines.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
    : [];

  if (!Number.isFinite(at) || !tone) return null;

  return {
    at,
    owner: normalizeDeviceUserId(v.owner),
    attempted,
    emptied,
    pendingBefore: toCount(v.pendingBefore),
    pendingAfter: toCount(v.pendingAfter),
    quarantined: toCount(v.quarantined),
    readFailedAfter: v.readFailedAfter === true,
    tone,
    lines: lines.map((l) => (l.length > MAX_MESSAGE_CHARS ? `${l.slice(0, MAX_MESSAGE_CHARS)}…` : l)),
  };
}

/**
 * HITO 112: quién está leyendo. Se exige explícitamente para que ningún lector
 * nuevo pueda olvidarse de comprobar la propiedad: el compilador lo impide.
 */
export interface ReportReadOptions {
  /** Dueño actual del dispositivo (`readDeviceUserId()`), o `null` si no se sabe. */
  deviceUserId: string | null;
  now?: number;
}

/**
 * Guarda el reporte del último cierre. Best-effort: no debe romper el logout.
 * El dueño se sella acá, leyendo el marcador del dispositivo, para que el
 * archivo persistido siempre diga de quién es aunque el llamador lo omita.
 */
export async function saveLogoutReport(report: LogoutDrainReport): Promise<void> {
  try {
    const owner = normalizeDeviceUserId(report.owner) ?? (await readDeviceUserId());
    await AsyncStorage.setItem(LOGOUT_REPORT_KEY, JSON.stringify({ ...report, owner }));
  } catch {
    // Sin almacenamiento no se puede avisar después; no se interrumpe la salida.
  }
}

/**
 * Lee el reporte persistido; descarta y borra uno vencido, corrupto o de OTRO
 * dueño. Un reporte con dueño desconocido tampoco se muestra: no se puede
 * probar que sea de quien está mirando la pantalla de login.
 */
export async function loadLogoutReport(
  options: ReportReadOptions,
): Promise<LogoutDrainReport | null> {
  const now = options.now ?? Date.now();
  let raw: string | null = null;
  try {
    raw = await AsyncStorage.getItem(LOGOUT_REPORT_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  const report = parseLogoutReport(raw);
  const stale = !report || !Number.isFinite(now) || now - report.at > REPORT_MAX_AGE_MS;
  const viewer = normalizeDeviceUserId(options.deviceUserId);
  // Sin dueño sellado no se puede probar nada; con dueño, tiene que ser quien
  // está mirando. (Un `viewer` desconocido ya cae en `!==` y no hace falta
  // comprobarlo aparte: sería un término redundante, no una guarda.)
  const foreign = !report || !report.owner || report.owner !== viewer;
  if (stale || foreign) {
    await clearLogoutReport();
    return null;
  }
  return report;
}

/** Consume el reporte: se muestra una sola vez y se borra. */
export async function consumeLogoutReport(
  options: ReportReadOptions,
): Promise<LogoutDrainReport | null> {
  const report = await loadLogoutReport(options);
  if (report) await clearLogoutReport();
  return report;
}

export async function clearLogoutReport(): Promise<void> {
  try {
    await AsyncStorage.removeItem(LOGOUT_REPORT_KEY);
  } catch {
    // idem: la limpieza es best-effort.
  }
}
