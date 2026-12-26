// Presentación de cobros. Puro (sin React Native) para testearlo en CI.
//
// El vocabulario es cerrado, el mismo que valida `record_payment` (0025): un
// estado que no está en la lista se muestra como "Desconocido", nunca se
// aproxima a "Aprobado". El importe se formatea a mano (miles con punto,
// decimales con coma) para no depender de Intl en Hermes.

export const PAYMENT_STATUS_LABELS: Readonly<Record<string, string>> = {
  approved: 'Aprobado',
  authorized: 'Autorizado',
  pending: 'Pendiente',
  in_process: 'En proceso',
  in_mediation: 'En mediación',
  rejected: 'Rechazado',
  cancelled: 'Cancelado',
  refunded: 'Reembolsado',
  charged_back: 'Contracargo',
  unknown: 'Desconocido',
};

/** Estados en los que Mercado Pago ya no va a mover el pago por sí solo. */
export const FINAL_PAYMENT_STATUSES: readonly string[] = ['approved', 'refunded', 'charged_back'];

export function paymentStatusLabel(status: unknown): string {
  if (typeof status !== 'string') return 'Desconocido';
  return PAYMENT_STATUS_LABELS[status] ?? 'Desconocido';
}

export function isFinalPaymentStatus(status: unknown): boolean {
  return typeof status === 'string' && FINAL_PAYMENT_STATUSES.includes(status);
}

/**
 * `numeric(12,2)` del servidor -> "ARS 1.500,50". Sin moneda válida no se
 * inventa un símbolo: se muestra solo el importe.
 */
export function formatPaymentAmount(amount: unknown, currency: unknown): string {
  const value = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(value)) return '—';

  const sign = value < 0 ? '-' : '';
  const [integer, decimals] = Math.abs(value).toFixed(2).split('.');
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const money = `${sign}${grouped},${decimals}`;
  const code = typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? currency : null;
  return code ? `${code} ${money}` : money;
}
