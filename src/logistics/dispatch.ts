// Flujo de despacho de proveedores (QR/check-in).
// Puro y compartido por la capa mock y la capa live para que el avance de estado
// sea idéntico en ambas.

export const PROVIDER_FLOW = [
  'pending',
  'confirmed',
  'in_transit',
  'at_door',
  'load_in',
  'live',
  'load_out',
  'done',
] as const;

export type ProviderStatus = (typeof PROVIDER_FLOW)[number];

// Estados terminales fuera del flujo: el esquema remoto los admite
// (schema.sql), así que un check-in puede encontrarlos. No se avanzan ni se
// reinician: sacar un proveedor cancelado de `cancelled` es una decisión
// humana, no un efecto colateral de escanear un QR.
export const TERMINAL_PROVIDER_STATUSES = ['late', 'cancelled'] as const;

export type TerminalProviderStatus = (typeof TERMINAL_PROVIDER_STATUSES)[number];

export function isProviderStatus(value: string): value is ProviderStatus {
  return (PROVIDER_FLOW as readonly string[]).includes(value);
}

export function isTerminalProviderStatus(value: string): value is TerminalProviderStatus {
  return (TERMINAL_PROVIDER_STATUSES as readonly string[]).includes(value);
}

/** Tipo de transición que produce un check-in sobre `current`. */
export type CheckInKind = 'advance' | 'done' | 'terminal' | 'unknown';

/**
 * Qué haría un check-in sobre `current`, sin escribir nada.
 * `unknown` (valor corrupto o de una versión futura) tampoco se toca: antes se
 * reiniciaba a `pending`, lo que resucitaba filas en cualquier estado no
 * previsto. Un estado que no se entiende se deja como está y se reporta.
 */
export function checkInKind(current: string): CheckInKind {
  if (isTerminalProviderStatus(current)) return 'terminal';
  if (!isProviderStatus(current)) return 'unknown';
  return current === PROVIDER_FLOW[PROVIDER_FLOW.length - 1] ? 'done' : 'advance';
}

/**
 * Estado siguiente en el flujo. En `done` se queda igual; en un estado
 * terminal o desconocido devuelve el mismo valor (nunca `pending`).
 */
export function nextProviderStatus(current: string): string {
  if (checkInKind(current) !== 'advance') return current;
  const i = PROVIDER_FLOW.indexOf(current as ProviderStatus);
  return PROVIDER_FLOW[i + 1];
}
