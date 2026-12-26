import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, FlatList, Pressable, ScrollView } from 'react-native';
import { database } from '../db/database';
import { observeEventPayments } from '../db/repository';
import type { PaymentModel } from '../db/models';
import { formatAuditTime } from '../audit/format';
import { formatPaymentAmount, paymentStatusLabel } from './format';
import {
  PAYMENT_FILTERS,
  matchesPaymentFilter,
  summarizePayments,
  type PaymentFilterKey,
} from './summary';

// HITO 73/74: cobros del evento. Se leen del espejo local que llena el pull
// (payments es pull-only), así que siguen visibles sin red. RLS ya limitó el
// pull a los eventos del dueño; acá no se filtra por usuario.
//
// HITO 74: el encabezado muestra el total cobrado (sólo `approved`, agrupado
// por moneda) y los conteos por estado sobre TODOS los cobros del evento; los
// filtros sólo recortan la lista que se dibuja.
export function PaymentsPanel({ eventId, limit = 50 }: { eventId: string; limit?: number }) {
  const [rows, setRows] = useState<PaymentModel[]>([]);
  const [filter, setFilter] = useState<PaymentFilterKey>('all');

  useEffect(() => {
    const sub = observeEventPayments(database, eventId).subscribe({
      next: setRows,
      error: () => setRows([]),
    });
    return () => sub.unsubscribe();
  }, [eventId]);

  const summary = useMemo(() => summarizePayments(rows), [rows]);
  const visible = useMemo(
    () => rows.filter((row) => matchesPaymentFilter(row.status, filter)).slice(0, limit),
    [rows, filter, limit],
  );

  return (
    <View>
      <View style={{ padding: 8 }}>
        {summary.approvedTotals.length === 0 ? (
          <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>Cobrado: —</Text>
        ) : (
          summary.approvedTotals.map((total) => (
            <Text
              key={total.currency ?? 'sin-moneda'}
              style={{ fontFamily: 'monospace', fontWeight: '700' }}
            >
              Cobrado: {formatPaymentAmount(total.amount, total.currency)}
            </Text>
          ))
        )}
        <Text style={{ fontFamily: 'monospace', opacity: 0.8 }}>
          {summary.total} cobro{summary.total === 1 ? '' : 's'} · {summary.approved} aprobado
          {summary.approved === 1 ? '' : 's'}
        </Text>
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View style={{ flexDirection: 'row', paddingHorizontal: 8, paddingBottom: 8 }}>
          {PAYMENT_FILTERS.map((def) => {
            const active = def.key === filter;
            const count = summary.counts[def.key];
            return (
              <Pressable
                key={def.key}
                onPress={() => setFilter(def.key)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={{
                  paddingVertical: 6,
                  paddingHorizontal: 12,
                  marginRight: 8,
                  borderRadius: 16,
                  backgroundColor: active ? '#2B7FFF' : '#DDD',
                }}
              >
                <Text style={{ color: active ? '#fff' : '#111', fontFamily: 'monospace' }}>
                  {def.label} ({count})
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>

      <FlatList
        data={visible}
        keyExtractor={(row) => row.id}
        ListEmptyComponent={
          <Text style={{ padding: 8, fontFamily: 'monospace' }}>
            {summary.total === 0 ? 'Sin cobros registrados todavía.' : 'Ningún cobro en este filtro.'}
          </Text>
        }
        renderItem={({ item }) => (
          <View style={{ padding: 8 }}>
            <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>
              {formatPaymentAmount(item.amount, item.currency)} · {paymentStatusLabel(item.status)}
            </Text>
            <Text style={{ fontFamily: 'monospace', opacity: 0.8 }}>
              {formatAuditTime(item.receivedAt ?? item.updatedAt)}
              {item.statusDetail ? ` · ${item.statusDetail}` : ''}
            </Text>
          </View>
        )}
      />
    </View>
  );
}
