import fs from 'fs';
import path from 'path';
import {
  formatPaymentAmount,
  isFinalPaymentStatus,
  paymentStatusLabel,
} from '../src/payments/format';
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
