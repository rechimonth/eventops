// Persistencia del token de invitación entre el login y la aceptación (HITO 34).
//
// HITO 33 dejó un hueco: si el invitado no tiene sesión, `invite/[token]` pide
// login y el guard reemplaza la ruta, así que el token del enlace se pierde y
// hay que reabrirlo a mano después de entrar.
//
// Acá se guarda el token pendiente en AsyncStorage ANTES de mandar a login y se
// retoma cuando la sesión vuelve. La validación y la decisión de ruta son puras
// (sin AsyncStorage) para poder probarlas sin red ni UI.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { isValidInviteToken } from './invitations';
import { withLocalStorageMutation } from '../db/localMaintenance';

export const PENDING_INVITE_KEY = '@eventops/pending-invite';
// Más corto que la vigencia de la invitación (14 días): si alguien no completa
// el login en una semana, es preferible que reabra el enlace.
export const PENDING_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PENDING_INVITE_VERSION = 1;

export interface PendingInvite {
  token: string;
  savedAt: number;
}

/** Devuelve el JSON a persistir, o `null` si el token no tiene forma válida. */
export function serializePendingInvite(token: unknown, savedAt: number): string | null {
  if (!isValidInviteToken(token)) return null;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null;
  return JSON.stringify({ v: PENDING_INVITE_VERSION, token, savedAt });
}

/** Parsea el token pendiente; `null` si está corrupto, vencido o es de otra versión. */
export function parsePendingInvite(
  raw: string | null | undefined,
  now: number = Date.now(),
): PendingInvite | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  if (obj.v !== PENDING_INVITE_VERSION) return null;
  if (!isValidInviteToken(obj.token)) return null;
  const savedAt = obj.savedAt;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null;
  if (now - savedAt >= PENDING_INVITE_TTL_MS) return null;
  return { token: obj.token, savedAt };
}

/**
 * Ruta a la que ir tras autenticarse. Con token pendiente se retoma la
 * aceptación; si no, al panel del organizador.
 */
export function resolvePostLoginRoute(token: string | null | undefined): string {
  return isValidInviteToken(token) ? `/invite/${token}` : '/(organizer)/dashboard';
}

/** Guarda el token pendiente. Devuelve `false` si es inválido o el storage falla. */
export async function rememberPendingInvite(
  token: string,
  now: number = Date.now(),
): Promise<boolean> {
  const raw = serializePendingInvite(token, now);
  if (!raw) return false;
  try {
    await withLocalStorageMutation(() => AsyncStorage.setItem(PENDING_INVITE_KEY, raw));
    return true;
  } catch {
    return false;
  }
}

/** Lee y limpia el token pendiente si venció o está corrupto. */
export async function readPendingInvite(now: number = Date.now()): Promise<string | null> {
  let raw: string | null = null;
  try {
    raw = await AsyncStorage.getItem(PENDING_INVITE_KEY);
  } catch {
    return null;
  }
  const parsed = parsePendingInvite(raw, now);
  if (!parsed) {
    if (raw) await clearPendingInvite();
    return null;
  }
  return parsed.token;
}

/** Borra el token pendiente; un fallo de storage nunca debe romper el login. */
export async function clearPendingInvite(): Promise<void> {
  try {
    await withLocalStorageMutation(() => AsyncStorage.removeItem(PENDING_INVITE_KEY));
  } catch {
    // best effort
  }
}
