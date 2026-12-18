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

/** Estado siguiente en el flujo; en el terminal se queda igual. Desconocido -> primer estado. */
export function nextProviderStatus(current: string): ProviderStatus {
  const i = PROVIDER_FLOW.indexOf(current as ProviderStatus);
  if (i < 0) return PROVIDER_FLOW[0];
  return PROVIDER_FLOW[Math.min(i + 1, PROVIDER_FLOW.length - 1)];
}
