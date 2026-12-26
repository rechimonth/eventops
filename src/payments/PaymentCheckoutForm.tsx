// HITO 76: "Generar cobro" en la sección COBROS del panel.
//
// El webhook (HITO 72) ya enlazaba un pago a su evento y `POST
// /payments/checkout` (HITO 75) ya generaba la preferencia, pero el organizador
// no tenía botón: la capacidad era inalcanzable desde la app. Este formulario
// pide importe y moneda, crea la preferencia y comparte el `init_point`.
//
// Toda la interpretación vive en `payments/checkout` (pura y testeada). Acá sólo
// se dibuja el estado: importe interpretado, error por código y enlace listo.

import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Button, Pressable, Share, Text, TextInput, View } from 'react-native';
import { usePaymentCheckout } from '../hooks/usePaymentCheckout';
import { formatPaymentAmount } from './format';
import {
  CHECKOUT_CURRENCIES,
  DEFAULT_CHECKOUT_CURRENCY,
  buildCheckoutRequest,
  buildCheckoutShare,
  checkoutErrorMessage,
  parseAmountInput,
} from './checkout';

const inputStyle = {
  borderWidth: 1,
  borderColor: '#334',
  padding: 8,
  marginVertical: 4,
  color: '#E6EDF3',
} as const;

export function PaymentCheckoutForm({
  eventId,
  eventName,
}: {
  eventId: string;
  eventName?: string;
}) {
  const [amountText, setAmountText] = useState('');
  const [currency, setCurrency] = useState(DEFAULT_CHECKOUT_CURRENCY);
  const [formError, setFormError] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  // El mensaje se congela al crear el cobro: si el organizador cambia el
  // importe después, el enlace compartido debe seguir diciendo lo que se cobra.
  const [created, setCreated] = useState<{ link: string; title: string; message: string } | null>(
    null,
  );
  const { loading, result, create, reset } = usePaymentCheckout();

  const parsed = useMemo(() => parseAmountInput(amountText), [amountText]);
  const preview = parsed.ok ? formatPaymentAmount(parsed.amount, currency) : null;

  const onGenerate = async () => {
    setFormError(null);
    setShareError(null);
    setCreated(null);
    reset();
    const request = buildCheckoutRequest({ eventId, amount: amountText, currency, eventName });
    if (!request.ok) {
      setFormError(request.message);
      return;
    }
    const outcome = await create(request.body);
    if (!outcome.ok) return;
    const link = outcome.data.initPoint;
    setCreated({
      link,
      ...buildCheckoutShare({
        link,
        amount: request.body.amount,
        currency: request.body.currency,
        eventName,
      }),
    });
  };

  const onShare = async () => {
    if (!created) return;
    setShareError(null);
    try {
      await Share.share({ title: created.title, message: created.message });
    } catch {
      setShareError('No se pudo abrir el menú de compartir.');
    }
  };

  const errorText =
    formError ??
    (result && !result.ok ? checkoutErrorMessage(result.code, result.reason) : null);

  return (
    <View style={{ padding: 8 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>Generar cobro</Text>
      <TextInput
        placeholder="Importe (ej. 15000 o 15.000,50)"
        value={amountText}
        onChangeText={setAmountText}
        keyboardType="decimal-pad"
        style={inputStyle}
        accessibilityLabel="Importe del cobro"
      />
      {preview ? (
        <Text style={{ fontFamily: 'monospace', opacity: 0.8 }}>Se cobrará {preview}</Text>
      ) : null}
      {!parsed.ok && parsed.reason !== 'empty' ? (
        <Text style={{ fontFamily: 'monospace', color: '#D29922' }}>
          Revisá el importe: no se pudo interpretar.
        </Text>
      ) : null}

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginVertical: 4 }}>
        {CHECKOUT_CURRENCIES.map((def) => {
          const active = def.code === currency;
          return (
            <Pressable
              key={def.code}
              onPress={() => setCurrency(def.code)}
              accessibilityRole="button"
              accessibilityLabel={`Moneda ${def.code} (${def.label})`}
              accessibilityState={{ selected: active }}
              style={{
                paddingVertical: 4,
                paddingHorizontal: 10,
                marginRight: 8,
                marginBottom: 4,
                borderRadius: 12,
                backgroundColor: active ? '#2B7FFF' : '#DDD',
              }}
            >
              <Text style={{ color: active ? '#fff' : '#111', fontFamily: 'monospace' }}>
                {def.code}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {loading ? (
        <ActivityIndicator accessibilityLabel="Generando cobro" />
      ) : (
        <Button
          title="Generar cobro"
          onPress={onGenerate}
          disabled={!parsed.ok || !eventId}
        />
      )}

      {errorText ? (
        <Text style={{ fontFamily: 'monospace', color: '#FF6B6B', marginTop: 4 }}>{errorText}</Text>
      ) : null}

      {created ? (
        <View style={{ marginTop: 8 }}>
          <Text style={{ fontFamily: 'monospace', color: '#3FB950' }}>
            Enlace de pago listo para enviar.
          </Text>
          <Text
            selectable
            style={{ fontFamily: 'monospace', fontSize: 12, color: '#8B949E', marginVertical: 4 }}
          >
            {created.link}
          </Text>
          <Button title="Compartir enlace" onPress={onShare} />
          {shareError ? (
            <Text style={{ fontFamily: 'monospace', color: '#FF6B6B' }}>{shareError}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
