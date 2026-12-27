// HITO 78: "Conciliar cobros" en la sección COBROS del panel.
//
// El webhook enlaza pagos en tiempo real y `POST /payments/reconcile` recupera
// los que Mercado Pago no logró entregar (reintentos finitos). Este botón pide
// esa conciliación y muestra el resumen; el espejo local se actualiza en el
// siguiente pull, igual que cualquier otro pago.
//
// Toda la interpretación vive en `payments/reconcile` (pura y testeada). Acá sólo
// se dibuja el estado: cargando, error por código y conteos del servidor.

import React, { useState } from 'react';
import { ActivityIndicator, Button, Text, View } from 'react-native';
import { usePaymentReconcile } from '../hooks/usePaymentReconcile';
import {
  RECONCILE_ERROR_TEXT,
  buildReconcileRequest,
  reconcileSummaryText,
} from './reconcile';

export function PaymentsReconcile({ eventId }: { eventId: string }) {
  const { loading, result, reconcile, reset } = usePaymentReconcile();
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
  const successText = result && result.ok ? reconcileSummaryText(result.data) : null;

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
            color: result?.ok && result.data.truncated ? '#D29922' : '#3FB950',
            marginTop: 4,
          }}
        >
          {successText}
        </Text>
      ) : null}
    </View>
  );
}
