// HITO 46: último intento de enviar el trabajo pendiente antes de cerrar sesión.
//
// El HITO 45 avisa cuando quedan cambios sin subir, pero no intenta enviarlos:
// si la red volvió justo antes de salir, el usuario igual veía el aviso y podía
// perder el trabajo por aceptar el cierre. Este módulo hace un drenaje
// best-effort (outbox de colaboradores + cola de reintentos + push/pull) para
// que el guard vuelva a medir después. Si falla o tarda, no se fuerza nada: el
// guard pide confirmación como antes.
//
// La importación es diferida desde `logoutGuard` para no arrastrar React Native
// ni WatermelonDB a los tests de lógica pura.

import { flushMembersOutbox } from '../lib/membersClient';
import { getSharedLoop } from './sharedLoop';
import { useSyncUI } from './useSyncUI';

export interface FinalFlushResult {
  /** true solo si no hubo errores, no quedó outbox y el sync terminó en `ok`. */
  ok: boolean;
  /** Operaciones de colaboradores que siguen en la cola tras el drenaje. */
  memberOpsRemaining: number;
  /** Estado final publicado por el semáforo (`ok`, `offline`, `error`, …). */
  syncState: string;
  errors: unknown[];
}

export async function finalFlush(): Promise<FinalFlushResult> {
  const errors: unknown[] = [];
  let memberOpsRemaining = 0;

  try {
    const summary = await flushMembersOutbox();
    memberOpsRemaining = summary.remaining.length;
  } catch (error) {
    errors.push(error);
  }

  try {
    // `syncNow` ya deduplica contra el bucle vivo y no lanza: publica el estado.
    await getSharedLoop().syncNow();
  } catch (error) {
    errors.push(error);
  }

  const syncState = useSyncUI.getState().state;
  return {
    ok: errors.length === 0 && memberOpsRemaining === 0 && syncState === 'ok',
    memberOpsRemaining,
    syncState,
    errors,
  };
}
