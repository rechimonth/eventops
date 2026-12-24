import React, { useEffect, useState } from 'react';
import { View, Text, FlatList } from 'react-native';
import { database } from '../db/database';
import { observeAuditLogs } from '../db/repository';
import type { AuditLogModel } from '../db/models';
import { formatAuditLine } from './format';

// Auditoría: quién modificó qué (pareja 1 vs pareja 2 vs planner).
// HITO 41: se lee del espejo local que llena el pull (audit_logs es pull-only),
// así que sigue mostrando lo último sincronizado aunque el salón no tenga red.
// El RLS ya acota qué eventos ve cada rol; acá no se filtra por usuario.
export function AuditList({ eventId, limit = 50 }: { eventId: string; limit?: number }) {
  const [rows, setRows] = useState<AuditLogModel[]>([]);

  useEffect(() => {
    const sub = observeAuditLogs(database, eventId, limit).subscribe({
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
          Sin cambios registrados todavía.
        </Text>
      }
      renderItem={({ item }) => (
        <View style={{ padding: 8 }}>
          <Text style={{ fontFamily: 'monospace' }}>
            {formatAuditLine({
              actor: item.actor,
              action: item.action,
              entity: item.entity,
              entityId: item.entityId,
              at: item.createdAt ?? item.updatedAt,
            })}
          </Text>
        </View>
      )}
    />
  );
}
