// HITO 112: saber de quién es el dispositivo sin arrastrar la base local.
//
// El marcador «quién usó este dispositivo por última vez» lo escribe el
// aislamiento de inquilino y lo necesitan pantallas SIN sesión, como el login,
// que muestra el reporte del último cierre. Importar `localTenant` desde el
// login arrastraría WatermelonDB, así que el marcador vive en este módulo hoja:
// solo depende de AsyncStorage y se puede importar desde cualquier lado.

import AsyncStorage from '@react-native-async-storage/async-storage';

export const DEVICE_USER_KEY = '@eventops/last-user-id';

/** Mínimo que hace falta de un almacén para leer el marcador. */
export interface DeviceUserStore {
  getItem(key: string): Promise<string | null>;
}

/**
 * Id del último usuario que adoptó este dispositivo, normalizado igual que en
 * `localTenant` (sin espacios, minúsculas). `null` si nunca hubo uno o si no se
 * pudo leer: quien decide visibilidad debe tratarlo como «no sé de quién es».
 */
export async function readDeviceUserId(
  store: DeviceUserStore = AsyncStorage,
): Promise<string | null> {
  try {
    const raw = await store.getItem(DEVICE_USER_KEY);
    return normalizeDeviceUserId(raw);
  } catch {
    return null;
  }
}

export function normalizeDeviceUserId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}
