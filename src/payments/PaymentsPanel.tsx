import React, { useEffect, useState } from 'react';
import { View, Text, FlatList } from 'react-native';
import { database } from '../db/database';
import { observePayments } from '../db/repository';
import type { PaymentModel } from '../db/models';
import { formatAuditTime } from '../audit/format';
import { formatPaymentAmount, paymentStatusLabel } from './format';

// HITO 73: cobros del evento. Se leen del espejo local que llena el pull
// (payments es pull-only), así que siguen visibles sin red. RLS ya limitó el
// pull a los eventos del dueño; acá no se filtra por usuario.
export function PaymentsPanel({ eventId, limit = 50 }: { eventId: string; limit?: number }) {
  const [rows, setRows] = useState<PaymentModel[]>([]);

  useEffect(() => {
    const sub = observePayments(database, eventId, limit).subscribe({
      next: setRows,
      error: () => setRows([]),
    });
    return () => sub.unsubscribe();
  }, [eventId, limit]);

  return (
    <FlatList
      data={rows}
      keyExtractor={(row) => row.id}
      ListEmptyComponent={
        <Text style={{ padding: 8, fontFamily: 'monospace' }}>
          Sin cobros registrados todavía.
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
  );
}
