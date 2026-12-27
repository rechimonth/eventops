// HITO 82: botón "Actualizar cobros" del panel COBROS.
//
// `payments` es pull-only y el pull periódico tarda hasta 5 minutos: un cobro
// generado o pagado recién se ve cuando ese ciclo corre. Este botón pide el
// pull dirigido en el acto y dice el resultado real (nunca "actualizado" si el
// pull falló).
//
// La lógica vive en `payments/refresh` y `hooks/usePaymentsRefresh`; acá sólo se
// dibuja el estado.

import React from 'react';
import { ActivityIndicator, Button, Text, View } from 'react-native';
import { usePaymentsRefresh } from '../hooks/usePaymentsRefresh';
import { manualRefreshText } from './refresh';

export function PaymentsRefresh() {
  const { running, outcome, refresh } = usePaymentsRefresh();
  const text = manualRefreshText(running, outcome);
  const failed = outcome !== null && !outcome.ok;

  return (
    <View style={{ padding: 8 }}>
      {running ? (
        <ActivityIndicator accessibilityLabel="Actualizando cobros" />
      ) : (
        <Button
          title="Actualizar cobros"
          onPress={() => {
            void refresh();
          }}
        />
      )}

      {text ? (
        <Text
          style={{
            fontFamily: 'monospace',
            color: failed ? '#FF6B6B' : running ? '#8B949E' : '#3FB950',
            marginTop: 4,
          }}
        >
          {text}
        </Text>
      ) : null}
    </View>
  );
}
