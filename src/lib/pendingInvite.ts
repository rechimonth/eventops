// Persistencia del token de invitación entre el login y la aceptación (HITO 34).
//
// HITO 33 dejó un hueco: si el invitado no tiene sesión, `invite/[token]` pide
// login y el guard reemplaza la ruta, así que el token del enlace se pierde y
// hay que reabrirlo a mano después de entrar.
//
// Acá se guarda el token pendiente en AsyncStorage ANTES de mandar a login y se
// retoma cuando la sesión vuelve. La validación y la decisión de ruta son puras
// (sin AsyncStorage) para poder probarlas sin red ni UI.
//
// HITO 56: el token es una CAPACIDAD (con una cuenta cualquiera, quien lo tenga
// entra al evento), así que se guarda sellado (`enc1.*`) cuando hay llave de
// dispositivo. Un sobre que no se puede abrir NO se trata como "no hay nada":
// se conserva en disco y se informa `locked`, porque borrarlo perdería la
// invitación pendiente sin que el usuario lo sepa.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSealed, type FieldCryptoError } from '../db/fieldCrypto';
import { isValidInviteToken } from './invitations';
import { openInviteToken, sealInviteToken } from './pendingInviteCrypto';

export const PENDING_INVITE_KEY = '@eventops/pending-invite';
// Más corto que la vigencia de la invitación (14 días): si alguien no completa
// el login en una semana, es preferible que reabra el enlace.
export const PENDING_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PENDING_INVITE_VERSION = 1;

export interface PendingInvite {
  token: string;
  savedAt: number;
}

/** Devuelve el JSON a persistir con el token EN CLARO. */
export function serializePendingInvite(token: unknown, savedAt: number): string | null {
  if (!isValidInviteToken(token)) return null;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null;
  return JSON.stringify({ v: PENDING_INVITE_VERSION, token, savedAt });
}

/**
 * Documento que realmente se escribe: mismo formato, con el token sellado si
 * hay llave. Si el cifrador falla devuelve `null` — nunca se degrada a texto
 * plano por un error (sería una fuga silenciosa).
 */
export function serializeSealedPendingInvite(token: unknown, savedAt: number): string | null {
  if (!isValidInviteToken(token)) return null;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null;
  try {
    return JSON.stringify({
      v: PENDING_INVITE_VERSION,
      token: sealInviteToken(token),
      savedAt,
    });
  } catch {
    return null;
  }
}

export interface PendingInviteState {
  /** Token en claro; `null` si no hay, venció, está corrupto o está bloqueado. */
  token: string | null;
  savedAt: number | null;
  /**
   * `true` solo cuando el documento está sellado y no se pudo abrir (llave
   * ausente o ajena). El documento se conserva en disco: puede volver a leerse
   * cuando la llave esté disponible.
   */
  locked: boolean;
  error?: FieldCryptoError;
}

function noInvite(): PendingInviteState {
  return { token: null, savedAt: null, locked: false };
}

/**
 * Interpreta el documento persistido sin tocar el storage. `locked` distingue
 * "no hay invitación" de "hay una invitación que este dispositivo no puede
 * abrir"; sin esa distinción, una llave equivocada parecería "nada pendiente".
 */
export function openPendingInvite(
  raw: string | null | undefined,
  now: number = Date.now(),
): PendingInviteState {
  if (!raw) return noInvite();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return noInvite();
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return noInvite();
  const obj = data as Record<string, unknown>;
  if (obj.v !== PENDING_INVITE_VERSION) return noInvite();

  const savedAt = obj.savedAt;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return noInvite();
  if (now - savedAt >= PENDING_INVITE_TTL_MS) return noInvite();

  if (isSealed(obj.token)) {
    const opened = openInviteToken(obj.token);
    if (opened.locked) {
      return { token: null, savedAt, locked: true, error: opened.error };
    }
    // Autenticó pero el contenido no tiene forma de token: documento corrupto.
    if (!isValidInviteToken(opened.token)) return noInvite();
    return { token: opened.token, savedAt, locked: false };
  }

  if (!isValidInviteToken(obj.token)) return noInvite();
  return { token: obj.token, savedAt, locked: false };
}

/**
 * Parsea el token pendiente en claro; `null` si está corrupto, vencido, es de
 * otra versión o está cifrado (para eso está `openPendingInvite`).
 */
export function parsePendingInvite(
  raw: string | null | undefined,
  now: number = Date.now(),
): PendingInvite | null {
  const state = openPendingInvite(raw, now);
  if (state.locked || state.token === null || state.savedAt === null) return null;
  return { token: state.token, savedAt: state.savedAt };
}

/**
 * Ruta a la que ir tras autenticarse. Con token pendiente se retoma la
 * aceptación; si no, al panel del organizador.
 */
export function resolvePostLoginRoute(token: string | null | undefined): string {
  return isValidInviteToken(token) ? `/invite/${token}` : '/(organizer)/dashboard';
}

/** Guarda el token pendiente (sellado si hay llave). `false` si es inválido o falla el storage. */
export async function rememberPendingInvite(
  token: string,
  now: number = Date.now(),
): Promise<boolean> {
  const raw = serializeSealedPendingInvite(token, now);
  if (!raw) return false;
  try {
    await AsyncStorage.setItem(PENDING_INVITE_KEY, raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lee el estado del token pendiente. Descarta del storage lo vencido o
 * corrupto (como antes), pero CONSERVA un documento bloqueado: un fallo de
 * descifrado no es motivo para perder la invitación.
 */
export async function readPendingInviteState(now: number = Date.now()): Promise<PendingInviteState> {
  let raw: string | null = null;
  try {
    raw = await AsyncStorage.getItem(PENDING_INVITE_KEY);
  } catch {
    return noInvite();
  }
  if (!raw) return noInvite();

  const state = openPendingInvite(raw, now);
  if (!state.locked && state.token === null) await clearPendingInvite();
  return state;
}

/** Lee el token pendiente en claro; `null` si no hay, venció o está bloqueado. */
export async function readPendingInvite(now: number = Date.now()): Promise<string | null> {
  return (await readPendingInviteState(now)).token;
}

/** Borra el token pendiente; un fallo de storage nunca debe romper el login. */
export async function clearPendingInvite(): Promise<void> {
  try {
    await AsyncStorage.removeItem(PENDING_INVITE_KEY);
  } catch {
    // best effort
  }
}
