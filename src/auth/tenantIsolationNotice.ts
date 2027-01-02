// HITO 111: fallar cerrado no puede ser mudo.
//
// `AuthProvider` decide no exponer la sesión cuando la purga del inquilino
// anterior no se puede completar (HITO 44 / HITO 109). Esa decisión es correcta,
// pero hasta acá la única señal era un `console.warn`: en un dispositivo el
// usuario vuelve a la pantalla de login sin saber por qué, reintenta el ingreso
// y el resultado es idéntico. Un login que nunca avanza y nunca explica nada es
// indistinguible de una app rota.
//
// Este módulo arma el aviso. Dos reglas:
//   * se cuenta QUÉ falló, no lo que decía el error: los pasos son constantes
//     nuestras, y el mensaje original puede arrastrar valores del almacén, rutas
//     o identificadores de sesión. Nada de eso se muestra ni se registra;
//   * el texto es acotado (líneas y longitud), así que ni un `cause` enorme ni
//     una excepción ajena pueden desbordar la pantalla.
//
// Módulo hoja a propósito: no importa `TenantIsolationError` porque eso arrastraría
// el motor de almacenamiento al login y a los tests. El contrato es el `name`
// que `localTenant.ts` fija en el constructor, que además sobrevive a que el
// bundler cargue dos copias del módulo (donde `instanceof` falla).

export const ISOLATION_NOTICE_TITLE = 'No se abrió la sesión';

/** Tope de líneas del aviso, incluida la explicación y el reintento. */
export const ISOLATION_NOTICE_MAX_LINES = 6;
/** Tope de pasos distintos que se enumeran. */
export const ISOLATION_NOTICE_MAX_STEPS = 3;
/** Tope defensivo por línea: el texto es propio, pero no se confía en el origen. */
export const ISOLATION_NOTICE_MAX_LINE_CHARS = 180;

export interface TenantIsolationNotice {
  title: string;
  lines: string[];
}

const INTRO = 'Los datos locales del usuario anterior no se pudieron limpiar del todo.';
const FAIL_CLOSED =
  'Por seguridad no se abrió la sesión: en este teléfono podrían verse datos de otra persona.';
const RETRY = 'Reintentá el ingreso. Si vuelve a fallar, liberá espacio o reinstalá la app.';

const REMOVE_ITEM_PREFIX = 'removeItem:';

/** Traducción de los pasos internos a algo que el usuario pueda accionar. */
const STEP_LABELS: Record<string, string> = {
  [REMOVE_ITEM_PREFIX]: 'No se pudo borrar una cola de envío o una caché.',
  resetDatabase: 'No se pudo borrar la base de datos local.',
  allKeys: 'No se pudo revisar el almacenamiento del dispositivo.',
  readLastUser: 'No se pudo leer qué usuario usó el dispositivo antes.',
  writeLastUser: 'No se pudo registrar el usuario de este dispositivo.',
};

function truncate(line: string): string {
  if (line.length <= ISOLATION_NOTICE_MAX_LINE_CHARS) return line;
  return `${line.slice(0, ISOLATION_NOTICE_MAX_LINE_CHARS - 1)}…`;
}

/**
 * Etiqueta del paso, o `null` si no es uno de los que conocemos.
 *
 * Un paso desconocido se omite en vez de mostrarse: el nombre crudo es detalle
 * interno (y podría llevar una clave con el id del evento), no algo que el
 * usuario pueda usar.
 */
function labelForStep(step: string): string | null {
  if (step.startsWith(REMOVE_ITEM_PREFIX)) return STEP_LABELS[REMOVE_ITEM_PREFIX];
  return STEP_LABELS[step] ?? null;
}

/** Pasos fallidos declarados por `wipeLocalTenantData` / `applyTenantTransition`. */
function failedSteps(error: unknown): string[] {
  const cause = (error as { cause?: unknown } | null | undefined)?.cause;
  if (!Array.isArray(cause)) return [];
  const steps: string[] = [];
  for (const failure of cause) {
    if (!failure || typeof failure !== 'object') continue;
    const step = (failure as { step?: unknown }).step;
    if (typeof step === 'string' && step.length > 0) steps.push(step);
  }
  return steps;
}

function isTenantIsolationError(error: unknown): boolean {
  // Sin `instanceof`: ver la nota del encabezado. `localTenant.ts` fija el
  // nombre en el constructor, así que es el contrato observable.
  return (error as { name?: unknown } | null | undefined)?.name === 'TenantIsolationError';
}

/**
 * Describe el fallo de aislamiento para mostrarlo en pantalla.
 *
 * Nunca incluye `error.message` ni los `cause[].error`: sólo etiquetas propias
 * derivadas de los nombres de paso.
 */
export function buildTenantIsolationNotice(error: unknown): TenantIsolationNotice {
  const labels: string[] = [];
  if (isTenantIsolationError(error)) {
    for (const step of failedSteps(error)) {
      const label = labelForStep(step);
      if (label && !labels.includes(label)) labels.push(label);
      if (labels.length === ISOLATION_NOTICE_MAX_STEPS) break;
    }
  }

  const lines = [INTRO, ...labels, FAIL_CLOSED, RETRY]
    .map(truncate)
    .slice(0, ISOLATION_NOTICE_MAX_LINES);

  return { title: ISOLATION_NOTICE_TITLE, lines };
}
