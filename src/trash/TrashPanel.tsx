// HITO 88: panel de la papelera del organizador.
//
// El borrado de un evento es lógico y ahora reversible. Este panel lista los
// tombstones del servidor (el dispositivo ya no los tiene: el pull los aplica
// como `deleted`) y ofrece restaurarlos. Restaurar requiere conexión: es la
// única operación de la app que no puede resolverse local-first, porque el
// evento borrado no existe en la base local para reescribirlo.

import React from 'react';
import { Button, Text, View } from 'react-native';
import { formatTrashLine } from './trash';
import { useTrash } from '../hooks/useTrash';

const monospace = { fontFamily: 'monospace' as const };

export function TrashPanel() {
  const { events, loading, loadingMore, restoring, error, notice, hasMore, refresh, loadMore, restore } =
    useTrash();
  const now = Date.now();
  const busy = loading || loadingMore || restoring !== null;

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ ...monospace, fontWeight: '700' }}>PAPELERA (EVENTOS BORRADOS)</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', marginVertical: 4 }}>
        <Button
          title={loading ? 'Actualizando…' : 'Actualizar papelera'}
          onPress={() => void refresh()}
          disabled={busy}
        />
      </View>
      {error ? <Text style={{ ...monospace, color: '#FF6B6B' }}>{error}</Text> : null}
      {notice ? <Text style={{ ...monospace, color: '#3FB950' }}>{notice}</Text> : null}
      {loading && events.length === 0 ? (
        <Text style={monospace}>Cargando papelera…</Text>
      ) : events.length === 0 ? (
        <Text style={monospace}>Papelera vacía</Text>
      ) : (
        <>
          {events.map((event) => (
            <View key={event.id} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 4 }}>
              <Text style={{ ...monospace, flex: 1 }}>{formatTrashLine(event, now)}</Text>
              <Button
                title={restoring === event.id ? 'Restaurando…' : 'Restaurar'}
                onPress={() => void restore(event.id)}
                disabled={restoring !== null}
              />
            </View>
          ))}
          <Text style={monospace}>Mostrando {events.length} evento(s) borrado(s)</Text>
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
