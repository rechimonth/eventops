// HITO 55: cifrado en reposo de los payloads de la cola de salida.
//
// El HITO 54 selló las columnas sensibles dentro de WatermelonDB, pero la cola
// de reintentos (`@eventops/retry-queue`) y su cuarentena guardan la FILA
// COMPLETA en AsyncStorage: un push que falla por falta de red deja el nombre,
// el teléfono y la dieta de los invitados en texto plano en el disco. Este
// módulo cierra ese borde con el mismo esquema que el resto (`enc1.*`,
// AES-256-GCM, llave por dispositivo del HITO 54).
//
// Se sella el payload entero, no columna a columna, porque la cola no tiene que
// ser consultable: basta con poder abrirlo al drenar. El sobre se ata a la tabla
// con AAD `aadFor(table, 'payload')`, así un payload de `guests` no se puede
// reinsertar como `events` (un invitado no se puede convertir en un evento).
//
// Compatibilidad: una cola escrita antes de este hito es JSON plano. El lector
// distingue por forma —el sobre se guarda como objeto marcador de una sola
// clave— y devuelve ese payload tal cual (nunca se interpreta como sellado).

import {
  aadFor,
  FieldCryptoError,
  getFieldCipher,
  isSealed,
} from '../db/fieldCrypto';

/** Clave del objeto marcador que reemplaza al payload en el disco. */
export const SEALED_PAYLOAD_KEY = '__eventops_sealed';

export interface SealedPayload {
  [SEALED_PAYLOAD_KEY]: string;
}

const PAYLOAD_AAD_COLUMN = 'payload';

export function isSealedPayload(value: unknown): value is SealedPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== SEALED_PAYLOAD_KEY) return false;
  return isSealed((value as Record<string, unknown>)[SEALED_PAYLOAD_KEY]);
}

/**
 * Payload tal como se guarda en AsyncStorage. Sin llave instalada (mocks, web,
 * Expo Go) es identidad: la cola sigue funcionando, en claro, y se avisa en la
 * documentación. Un payload ya sellado no se vuelve a sellar (idempotente).
 */
export function sealPayload(table: string, payload: unknown): unknown {
  if (isSealedPayload(payload)) return payload;
  if (!payload || typeof payload !== 'object') return payload;
  const cipher = getFieldCipher();
  if (!cipher) return payload;
  const json = JSON.stringify(payload);
  return { [SEALED_PAYLOAD_KEY]: cipher.seal(json, aadFor(table, PAYLOAD_AAD_COLUMN)) };
}

export interface OpenedPayload {
  payload: unknown;
  /**
   * `true` solo cuando el payload está sellado y no se pudo abrir (llave
   * ausente, ajena o sobre movido de tabla). El payload devuelto sigue siendo el
   * marcador con el texto cifrado: se conserva para no perder el registro y para
   * poder reintentarlo al recuperar la llave. Nunca se devuelve un sobre como si
   * fuera un dato.
   */
  locked: boolean;
  error?: FieldCryptoError;
}

export function openPayload(table: string, payload: unknown): OpenedPayload {
  if (!isSealedPayload(payload)) return { payload, locked: false };

  const cipher = getFieldCipher();
  if (!cipher) {
    const error = new FieldCryptoError(
      'NO_KEY',
      `la cola tiene un payload cifrado de ${table} y no hay llave instalada`,
    );
    return { payload, locked: true, error };
  }

  try {
    const json = cipher.open(payload[SEALED_PAYLOAD_KEY], aadFor(table, PAYLOAD_AAD_COLUMN));
    return { payload: JSON.parse(json), locked: false };
  } catch (caught) {
    const error =
      caught instanceof FieldCryptoError
        ? caught
        : new FieldCryptoError('AUTH', `payload de ${table} ilegible: ${String(caught)}`);
    return { payload, locked: true, error };
  }
}
