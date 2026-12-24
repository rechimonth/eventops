// HITO 56: el token de invitación pendiente se guarda CIFRADO en reposo.
//
// El HITO 34 persiste el token del enlace entre el login y la aceptación. Ese
// token es una CAPACIDAD: quien lo tiene y una cuenta cualquiera puede aceptar
// la invitación y quedar dentro del evento. Se guardaba en texto plano en
// AsyncStorage, que sí entra en los respaldos del dispositivo (a diferencia de
// SecureStore), así que una copia del respaldo entregaba la capacidad.
//
// Se reutiliza el esquema del HITO 54 (`enc1.*`, AES-256-GCM, llave por
// dispositivo) y el AAD de la columna real (`event_invitations.token`): un
// `guests.invite_slug` sellado no se puede reinsertar como token de invitación.
//
// Sin llave instalada (mocks, web, Expo Go) el sellado es identidad, igual que
// el resto de la app; se avisa en la documentación. Un valor sellado NUNCA se
// devuelve como si fuera el token: se falla cerrado y se conserva el sobre.

import { aadFor, FieldCryptoError, getFieldCipher, isSealed } from '../db/fieldCrypto';

export const INVITE_TOKEN_AAD = aadFor('event_invitations', 'token');

/**
 * Devuelve el token tal como debe guardarse. Idempotente (un sobre no se vuelve
 * a sellar) e identidad sin llave. Lanza si el cifrador falla: el llamador no
 * debe degradar a texto plano en silencio.
 */
export function sealInviteToken(token: string): string {
  if (isSealed(token)) return token;
  const cipher = getFieldCipher();
  if (!cipher) return token;
  return cipher.seal(token, INVITE_TOKEN_AAD);
}

export interface OpenedInviteToken {
  /** Token en claro, o `null` si el valor está sellado y no se pudo abrir. */
  token: string | null;
  locked: boolean;
  error?: FieldCryptoError;
}

/**
 * Abre el valor guardado en el campo `token`. Un valor no sellado (documento
 * escrito antes de este hito) se devuelve igual. Si está sellado y no hay llave
 * o la llave es ajena, devuelve `locked` con el error: el token NO se inventa.
 */
export function openInviteToken(value: unknown): OpenedInviteToken {
  if (!isSealed(value)) return { token: null, locked: false };
  const sealed = value as string;

  const cipher = getFieldCipher();
  if (!cipher) {
    return {
      token: null,
      locked: true,
      error: new FieldCryptoError(
        'NO_KEY',
        'el token de invitación guardado está cifrado y no hay llave instalada',
      ),
    };
  }

  try {
    return { token: cipher.open(sealed, INVITE_TOKEN_AAD), locked: false };
  } catch (caught) {
    const error =
      caught instanceof FieldCryptoError
        ? caught
        : new FieldCryptoError('AUTH', `token de invitación ilegible: ${String(caught)}`);
    return { token: null, locked: true, error };
  }
}
