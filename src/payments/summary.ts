// Resumen y filtros de cobros. Puro (sin React Native) para testearlo en CI.
//
// El total "cobrado" suma únicamente los pagos `approved`, agrupados por
// moneda: nunca se suman importes de monedas distintas. Un pago reembolsado o
// con contracargo ya no está `approved` (LWW por `mp_last_updated`, migración
// 0025), así que sale del total sin lógica extra.

export type PaymentFilterKey =
  | 'all'
  | 'approved'
  | 'pending'
  | 'in_mediation'
  | 'rejected'
  | 'refunded'
  | 'unknown';

export interface PaymentFilterDef {
  key: PaymentFilterKey;
  label: string;
  /** Estados incluidos. `all` y `unknown` se resuelven por separado. */
  statuses: readonly string[] | null;
}

export const PAYMENT_FILTERS: readonly PaymentFilterDef[] = [
  { key: 'all', label: 'Todos', statuses: null },
  { key: 'approved', label: 'Aprobados', statuses: ['approved'] },
  { key: 'pending', label: 'Pendientes', statuses: ['pending', 'in_process', 'authorized'] },
  { key: 'in_mediation', label: 'En mediación', statuses: ['in_mediation'] },
  { key: 'rejected', label: 'Rechazados', statuses: ['rejected', 'cancelled'] },
  { key: 'refunded', label: 'Devueltos', statuses: ['refunded', 'charged_back'] },
  { key: 'unknown', label: 'Desconocidos', statuses: null },
];

/** Estados reales que el backend acepta (0025). `unknown` no está: es el cajón. */
const REAL_STATUSES: readonly string[] = [
  'approved',
  'authorized',
  'pending',
  'in_process',
  'in_mediation',
  'rejected',
  'cancelled',
  'refunded',
  'charged_back',
];

export function isKnownPaymentStatus(status: unknown): boolean {
  return typeof status === 'string' && REAL_STATUSES.includes(status);
}

export function matchesPaymentFilter(status: unknown, key: PaymentFilterKey): boolean {
  if (key === 'all') return true;
  if (key === 'unknown') return !isKnownPaymentStatus(status);
  const def = PAYMENT_FILTERS.find((filter) => filter.key === key);
  if (!def || def.statuses === null) return true;
  return typeof status === 'string' && def.statuses.includes(status);
}

export interface PaymentTotal {
  currency: string | null;
  amount: number;
}

export interface PaymentSummary {
  total: number;
  approved: number;
  /** Suma de importes aprobados, una entrada por moneda presente. */
  approvedTotals: PaymentTotal[];
  counts: Record<PaymentFilterKey, number>;
}

export interface PaymentLike {
  status?: unknown;
  amount?: unknown;
  currency?: unknown;
}

function normalizeCurrency(currency: unknown): string | null {
  return typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? currency : null;
}

function toAmount(amount: unknown): number | null {
  const value = typeof amount === 'number' ? amount : Number(amount);
  return Number.isFinite(value) ? value : null;
}

export function summarizePayments(rows: readonly PaymentLike[]): PaymentSummary {
  const counts: Record<PaymentFilterKey, number> = {
    all: 0,
    approved: 0,
    pending: 0,
    in_mediation: 0,
    rejected: 0,
    refunded: 0,
    unknown: 0,
  };
  const byCurrency = new Map<string | null, number>();
  let approved = 0;

  for (const row of rows) {
    counts.all += 1;
    for (const def of PAYMENT_FILTERS) {
      if (def.key === 'all') continue;
      if (matchesPaymentFilter(row.status, def.key)) counts[def.key] += 1;
    }
    if (row.status !== 'approved') continue;

    approved += 1;
    const value = toAmount(row.amount);
    if (value === null) continue;
    const currency = normalizeCurrency(row.currency);
    byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + value);
  }

  const approvedTotals: PaymentTotal[] = [...byCurrency.entries()]
    .map(([currency, amount]) => ({ currency, amount }))
    .sort((a, b) => {
      if (a.currency === b.currency) return 0;
      if (a.currency === null) return 1;
      if (b.currency === null) return -1;
      return a.currency < b.currency ? -1 : 1;
    });

  return { total: counts.all, approved, approvedTotals, counts };
}
