// HITO 90: panel de la papelera de hijos de un evento.
//
// Borrar un invitado, un proveedor, un ítem de presupuesto o un nodo del
// cronograma es lógico, pero hasta ahora no tenía vuelta atrás: el dispositivo
// destruye su copia local al empujar el tombstone, así que sólo el servidor
// conserva la fila. Este panel lista esos tombstones por tabla y los restaura
// con `restore_child` (migración 0030). Requiere conexión, igual que la
// papelera de eventos: no hay nada local que "des-borrar".

import React from 'react';
import { Button, Text, View } from 'react-native';
import {
  CHILD_TABLE_LABEL,
  RESTORABLE_CHILD_TABLES,
  formatChildTrashLine,
} from './childTrash';
import { useChildTrash } from '../hooks/useChildTrash';

const monospace = { fontFamily: 'monospace' as const };

export function ChildTrashPanel({ eventId }: { eventId: string }) {
  const { items, loading, loadingMore, restoring, error, notice, hasMore, refresh, loadMore, restore } =
    useChildTrash(eventId);
  const now = Date.now();
  const busy = loading || loadingMore || restoring !== null;

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ ...monospace, fontWeight: '700' }}>PAPELERA DEL EVENTO</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', marginVertical: 4 }}>
        <Button
          title={loading ? 'Actualizando…' : 'Actualizar papelera'}
          onPress={() => void refresh()}
          disabled={busy}
        />
      </View>
      {error ? <Text style={{ ...monospace, color: '#FF6B6B' }}>{error}</Text> : null}
      {notice ? <Text style={{ ...monospace, color: '#3FB950' }}>{notice}</Text> : null}
      {loading && items.length === 0 ? (
        <Text style={monospace}>Cargando papelera…</Text>
      ) : items.length === 0 ? (
        <Text style={monospace}>No hay registros borrados en este evento</Text>
      ) : (
        <>
          {RESTORABLE_CHILD_TABLES.map((table) => {
            const rows = items.filter((item) => item.table === table);
            if (rows.length === 0) return null;
            return (
              <View key={table} style={{ marginTop: 8 }}>
                <Text style={monospace}>
                  {CHILD_TABLE_LABEL[table]} ({rows.length})
                </Text>
                {rows.map((item) => (
                  <View
                    key={item.id}
                    style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 4 }}
                  >
                    <Text style={{ ...monospace, flex: 1 }}>{formatChildTrashLine(item, now)}</Text>
                    <Button
                      title={restoring === item.id ? 'Restaurando…' : 'Restaurar'}
                      onPress={() => void restore(item.table, item.id)}
                      disabled={restoring !== null}
                    />
                  </View>
                ))}
              </View>
            );
          })}
          <Text style={monospace}>Mostrando {items.length} registro(s) borrado(s)</Text>
          {hasMore ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 4 }}>
              <Button
                title={loadingMore ? 'Cargando más…' : 'Cargar más'}
                onPress={() => void loadMore()}
                disabled={busy}
              />
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}
