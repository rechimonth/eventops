// HITO 78: "Conciliar cobros" en la sección COBROS del panel.
//
// El webhook enlaza pagos en tiempo real y `POST /payments/reconcile` recupera
// los que Mercado Pago no logró entregar (reintentos finitos). Este botón pide
// esa conciliación y muestra el resumen.
//
// HITO 80: con cobros nuevos, el hook refresca el espejo local antes de
// terminar, así el organizador ve el cobro en la lista en el acto. Si el
// refresco no se pudo, se dice y se aclara cuándo llegará.
//
// Toda la interpretación vive en `payments/reconcile` y `payments/refresh`
// (puras y testeadas). Acá sólo se dibuja el estado: cargando, error por código
// y conteos del servidor.

import React, { useState } from 'react';
import { ActivityIndicator, Button, Text, View } from 'react-native';
import { usePaymentReconcile } from '../hooks/usePaymentReconcile';
import {
  RECONCILE_ERROR_TEXT,
  buildReconcileRequest,
  reconcileSummaryText,
} from './reconcile';
import { reconcileRefreshText } from './refresh';

export function PaymentsReconcile({ eventId }: { eventId: string }) {
  const { loading, refreshing, result, refresh, reconcile, reset } = usePaymentReconcile();
  const [formError, setFormError] = useState<string | null>(null);

  const onReconcile = async () => {
    setFormError(null);
    reset();
    const request = buildReconcileRequest({ eventId });
    if (!request.ok) {
      setFormError(request.message);
      return;
    }
    await reconcile(request.body);
  };

  const errorText =
    formError ?? (result && !result.ok ? RECONCILE_ERROR_TEXT[result.code] : null);
  const indexed = result && result.ok ? result.data : null;
  const successText = indexed ? reconcileSummaryText(indexed) : null;
  const refreshText = indexed ? reconcileRefreshText(indexed, refresh) : null;
  const refreshFailed = refresh !== null && !refresh.ok;

  return (
    <View style={{ padding: 8 }}>
      {loading ? (
        <ActivityIndicator accessibilityLabel="Conciliando cobros" />
      ) : (
        <Button title="Conciliar cobros" onPress={onReconcile} disabled={!eventId} />
      )}

      {errorText ? (
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B', marginTop: 4 }}>{errorText}</Text>
      ) : null}

      {successText ? (
        <Text
          style={{
            fontFamily: 'monospace',
            color: indexed?.truncated ? '#D29922' : '#3FB950',
            marginTop: 4,
          }}
        >
          {successText}
        </Text>
      ) : null}

      {refreshText ? (
        <Text
          style={{
            fontFamily: 'monospace',
            color: refreshFailed ? '#FF6B6B' : refreshing ? '#8B949E' : '#3FB950',
            marginTop: 2,
          }}
        >
          {refreshing ? '⏳ ' : ''}
          {refreshText}
        </Text>
      ) : null}
    </View>
  );
}
