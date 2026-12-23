// Shadow Budgeting: +20% imprevistos + impuestos reales (ej. IVA AR 21%).
// Dinero en centavos enteros: todo se redondea a 2 decimales (0.1 + IVA + shadow = 0.14 exacto).

export const SHADOW_RATE = 0.2;

const cents = (n: number) => Math.round(n * 100) / 100;

/**
 * Canonical rate is fractional (0.21 = 21%). Values above 1 are treated as
 * legacy percentages from older clients/database rows and normalized.
 */
export function normalizeTaxRate(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0.21;
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw new RangeError('IVA inválido: debe estar entre 0% y 100%');
  }
  const fraction = rate > 1 ? rate / 100 : rate;
  return Math.round(fraction * 10000) / 10000;
}

export function quoteWithShadow(amount: number, taxRate = 0.21) {
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('monto inválido');
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) {
    throw new RangeError('IVA inválido (usar fracción entre 0 y 1)');
  }
  const tax = cents(amount * taxRate);
  const shadow = cents(amount * SHADOW_RATE);
  return { base: cents(amount), tax, shadow, total: cents(cents(amount) + tax + shadow) };
}

export function sumBudget(items: { amount: number; taxRate?: number }[]) {
  const acc = items.reduce(
    (a, it) => {
      const q = quoteWithShadow(it.amount, normalizeTaxRate(it.taxRate ?? 0.21));
      return { base: a.base + q.base, tax: a.tax + q.tax, shadow: a.shadow + q.shadow, total: a.total + q.total };
    },
    { base: 0, tax: 0, shadow: 0, total: 0 }
  );
  return { base: cents(acc.base), tax: cents(acc.tax), shadow: cents(acc.shadow), total: cents(acc.total) };
}
