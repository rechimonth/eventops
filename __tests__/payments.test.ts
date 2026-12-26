import fs from 'fs';
import path from 'path';
import {
  formatPaymentAmount,
  isFinalPaymentStatus,
  paymentStatusLabel,
} from '../src/payments/format';
import {
  matchesPaymentFilter,
  summarizePayments,
  PAYMENT_FILTERS,
} from '../src/payments/summary';
import { remoteToLocal, localToRemote, splitRemoteRows, TABLE_COLUMNS } from '../src/sync/mapping';
import { PULL_ONLY_TABLES, isPullOnlyTable, pushableChanges } from '../src/sync/tableScope';
import { schema } from '../src/db/watermelonSchema';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

const remotePayment = {
  id: '700100200300',
  event_id: 'e0000000-0000-4000-8000-000000000001',
  status: 'approved',
  status_detail: 'accredited',
  amount: 1500.5,
  currency: 'ARS',
  mp_last_updated: '2026-12-26T01:00:00.000Z',
  received_at: '2026-12-26T01:00:05.000Z',
  updated_at: '2026-12-26T01:00:05.000Z',
  // Columnas que la vista no expone: no deben llegar al espejo local.
  external_reference: 'e0000000-0000-4000-8000-000000000001',
  live_mode: false,
};

describe('cobros: presentación pura', () => {
  test('el vocabulario cerrado se traduce a etiquetas', () => {
    expect(paymentStatusLabel('approved')).toBe('Aprobado');
    expect(paymentStatusLabel('pending')).toBe('Pendiente');
    expect(paymentStatusLabel('in_process')).toBe('En proceso');
    expect(paymentStatusLabel('in_mediation')).toBe('En mediación');
    expect(paymentStatusLabel('charged_back')).toBe('Contracargo');
    expect(paymentStatusLabel('unknown')).toBe('Desconocido');
  });

  test('un estado fuera del vocabulario nunca se aproxima a Aprobado', () => {
    expect(paymentStatusLabel('aprobado')).toBe('Desconocido');
    expect(paymentStatusLabel('APPROVED')).toBe('Desconocido');
    expect(paymentStatusLabel(null)).toBe('Desconocido');
    expect(paymentStatusLabel(undefined)).toBe('Desconocido');
    expect(paymentStatusLabel(42)).toBe('Desconocido');
  });

  test('solo los estados finales de Mercado Pago se marcan como finales', () => {
    expect(isFinalPaymentStatus('approved')).toBe(true);
    expect(isFinalPaymentStatus('refunded')).toBe(true);
    expect(isFinalPaymentStatus('charged_back')).toBe(true);
    expect(isFinalPaymentStatus('pending')).toBe(false);
    expect(isFinalPaymentStatus('unknown')).toBe(false);
    expect(isFinalPaymentStatus(null)).toBe(false);
  });

  test('el importe se formatea sin Intl: miles con punto y coma decimal', () => {
    expect(formatPaymentAmount(1500.5, 'ARS')).toBe('ARS 1.500,50');
    expect(formatPaymentAmount(1000000, 'ARS')).toBe('ARS 1.000.000,00');
    expect(formatPaymentAmount(0, 'ARS')).toBe('ARS 0,00');
    expect(formatPaymentAmount('12.5', 'USD')).toBe('USD 12,50');
    expect(formatPaymentAmount(-1500.5, 'ARS')).toBe('ARS -1.500,50');
    expect(formatPaymentAmount(1234.567, 'ARS')).toBe('ARS 1.234,57');
  });

  test('sin moneda válida no se inventa un símbolo ni se rompe', () => {
    expect(formatPaymentAmount(1500.5, null)).toBe('1.500,50');
    expect(formatPaymentAmount(1500.5, 'ars')).toBe('1.500,50');
    expect(formatPaymentAmount('no-es-un-numero', 'ARS')).toBe('—');
    expect(formatPaymentAmount(Number.NaN, 'ARS')).toBe('—');
  });
});

describe('cobros: mapping remoto -> local', () => {
  test('convierte timestamps a epoch ms y descarta columnas no expuestas', () => {
    const local = remoteToLocal('payments', remotePayment);
    expect(local.id).toBe('700100200300');
    expect(local.event_id).toBe(remotePayment.event_id);
    expect(local.amount).toBe(1500.5);
    expect(local.mp_last_updated).toBe(Date.parse('2026-12-26T01:00:00.000Z'));
    expect(local.received_at).toBe(Date.parse('2026-12-26T01:00:05.000Z'));
    expect(local.updated_at).toBe(Date.parse('2026-12-26T01:00:05.000Z'));
    expect(local).not.toHaveProperty('external_reference');
    expect(local).not.toHaveProperty('live_mode');
  });

  test('un pago nuevo entra como created (no existe localmente)', () => {
    const changes = splitRemoteRows('payments', [remotePayment], new Set());
    expect(changes.created.map((r) => r.id)).toEqual(['700100200300']);
    expect(changes.updated).toEqual([]);
    expect(changes.deleted).toEqual([]);
  });

  test('un pago ya espejado entra como updated', () => {
    const changes = splitRemoteRows('payments', [remotePayment], new Set(['700100200300']));
    expect(changes.created).toEqual([]);
    expect(changes.updated.map((r) => r.id)).toEqual(['700100200300']);
  });
});

describe('cobros: pull-only', () => {
  test('payments se trae pero nunca se empuja', () => {
    expect(PULL_ONLY_TABLES).toContain('payments');
    expect(isPullOnlyTable('payments')).toBe(true);
    const changes = { payments: { created: [{ id: '1' }], updated: [], deleted: [] } };
    expect(pushableChanges(changes)).toEqual([]);
  });

  test('un pago no arrastra columnas que su tabla no espeja', () => {
    const remote = localToRemote('payments', remoteToLocal('payments', remotePayment), {
      now: '2026-12-26T03:00:00.000Z',
      writer: 'u1',
    });
    expect(remote).not.toHaveProperty('last_write_at');
    expect(remote).not.toHaveProperty('last_writer');
    expect(remote).not.toHaveProperty('is_deleted');
    expect(remote.updated_at).toBe('2026-12-26T03:00:00.000Z');
  });

  test('el espejo local declara las mismas columnas que el mapping', () => {
    const columns = (
      schema.tables as unknown as Record<string, { columnArray: { name: string }[] }>
    ).payments.columnArray.map((c) => c.name);
    expect(columns).toEqual(TABLE_COLUMNS.payments.filter((c) => c !== 'id'));
  });
});

describe('cobros: migración 0026', () => {
  const sql = read('supabase/migrations/0026_payments_owner_read.sql');

  test('expone una vista security_invoker (no un WHERE a mano sobre una vista definer)', () => {
    expect(sql).toMatch(/create or replace view public\.payments/i);
    expect(sql).toMatch(/security_invoker\s*=\s*true/i);
  });

  test('la RLS solo deja leer al dueño y excluye pagos sin evento', () => {
    expect(sql).toMatch(/create policy payments_owner_select/i);
    expect(sql).toMatch(/event_id is not null/i);
    expect(sql).toMatch(/e\.owner_id = auth\.uid\(\)/i);
  });

  test('authenticated recibe SELECT; no hay escrituras ni acceso anon', () => {
    expect(sql).toMatch(/grant select on public\.payments to authenticated/i);
    expect(sql).toMatch(/revoke all on public\.payments from public, anon, authenticated, service_role/i);
    expect(sql).not.toMatch(/grant (insert|update|delete)/i);
  });

  test('el cursor del pull tiene índice', () => {
    expect(sql).toMatch(/payments_updated_idx on private\.payments \(updated_at\)/i);
  });
});

describe('cobros: filtros y resumen (HITO 74)', () => {
  const row = (status: string, amount: number, currency: string | null = 'ARS') => ({
    status,
    amount,
    currency,
  });

  test('los filtros cubren todo el vocabulario real sin solaparse', () => {
    const real = [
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
    for (const status of real) {
      const hits = PAYMENT_FILTERS.filter(
        (def) => def.key !== 'all' && def.key !== 'unknown' && matchesPaymentFilter(status, def.key),
      );
      expect(hits.map((def) => def.key)).toHaveLength(1);
    }
  });

  test('cada filtro agrupa su vocabulario y no deja estados sueltos', () => {
    expect(matchesPaymentFilter('approved', 'approved')).toBe(true);
    expect(matchesPaymentFilter('pending', 'pending')).toBe(true);
    expect(matchesPaymentFilter('in_process', 'pending')).toBe(true);
    expect(matchesPaymentFilter('authorized', 'pending')).toBe(true);
    expect(matchesPaymentFilter('in_mediation', 'in_mediation')).toBe(true);
    expect(matchesPaymentFilter('rejected', 'rejected')).toBe(true);
    expect(matchesPaymentFilter('cancelled', 'rejected')).toBe(true);
    expect(matchesPaymentFilter('refunded', 'refunded')).toBe(true);
    expect(matchesPaymentFilter('charged_back', 'refunded')).toBe(true);
    expect(matchesPaymentFilter('approved', 'refunded')).toBe(false);
  });

  test('el filtro "todos" no recorta nada y "desconocidos" atrapa lo no reconocido', () => {
    expect(matchesPaymentFilter('approved', 'all')).toBe(true);
    expect(matchesPaymentFilter(null, 'all')).toBe(true);
    expect(matchesPaymentFilter('unknown', 'unknown')).toBe(true);
    expect(matchesPaymentFilter('aprobado', 'unknown')).toBe(true);
    expect(matchesPaymentFilter(null, 'unknown')).toBe(true);
    expect(matchesPaymentFilter('approved', 'unknown')).toBe(false);
  });

  test('sólo los aprobados suman al total cobrado, agrupados por moneda', () => {
    const summary = summarizePayments([
      row('approved', 1500.5),
      row('approved', 99.5),
      row('pending', 800),
      row('refunded', 1500),
      row('charged_back', 500),
      row('rejected', 300),
    ]);
    expect(summary.total).toBe(6);
    expect(summary.approved).toBe(2);
    expect(summary.approvedTotals).toEqual([{ currency: 'ARS', amount: 1600 }]);
    expect(summary.counts).toEqual({
      all: 6,
      approved: 2,
      pending: 1,
      in_mediation: 0,
      rejected: 1,
      refunded: 2,
      unknown: 0,
    });
  });

  test('nunca suma monedas distintas: una entrada por moneda', () => {
    const summary = summarizePayments([
      row('approved', 1000, 'ARS'),
      row('approved', 10, 'USD'),
      row('approved', 5, 'ARS'),
    ]);
    expect(summary.approvedTotals).toEqual([
      { currency: 'ARS', amount: 1005 },
      { currency: 'USD', amount: 10 },
    ]);
  });

  test('un importe inválido no contamina el total ni el conteo de aprobados', () => {
    const summary = summarizePayments([
      { status: 'approved', amount: 'no-es-numero', currency: 'ARS' },
      row('approved', 200),
    ]);
    expect(summary.approved).toBe(2);
    expect(summary.approvedTotals).toEqual([{ currency: 'ARS', amount: 200 }]);
  });

  test('sin moneda válida el total queda en el cajón sin moneda', () => {
    const summary = summarizePayments([row('approved', 50, 'ars')]);
    expect(summary.approvedTotals).toEqual([{ currency: null, amount: 50 }]);
  });

  test('un evento sin cobros resume a ceros sin romperse', () => {
    const summary = summarizePayments([]);
    expect(summary.total).toBe(0);
    expect(summary.approved).toBe(0);
    expect(summary.approvedTotals).toEqual([]);
    expect(summary.counts.all).toBe(0);
  });
});
