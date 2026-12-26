// HITO 76: hook que inyecta sesión y `fetch` en `paymentsClient`.
//
// La lógica está en `lib/paymentsClient` (pura y testeada); acá sólo se obtiene
// el access token de Supabase y se expone el estado para la UI.

import { useCallback, useMemo, useState } from 'react';
import {
  createPaymentCheckout,
  type CheckoutDeps,
  type CheckoutResult,
} from '../lib/paymentsClient';
import type { CheckoutRequestBody } from '../payments/checkout';
import { supabase } from '../lib/supabase';

const API_BASE = process.env.EXPO_PUBLIC_API_URL ?? process.env.EXPO_PUBLIC_AI_API ?? '';

async function currentToken(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

async function renewedToken(): Promise<string | null> {
  try {
    const { data, error } = await supabase.auth.refreshSession();
    if (error) return null;
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

export function usePaymentCheckout() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<CheckoutResult | null>(null);

  const deps = useMemo<CheckoutDeps>(
    () => ({
      apiBase: API_BASE,
      getToken: currentToken,
      refreshToken: renewedToken,
      fetch: (url, init) => fetch(url, init),
    }),
    [],
  );

  const create = useCallback(
    async (body: CheckoutRequestBody): Promise<CheckoutResult> => {
      setLoading(true);
      try {
        const next = await createPaymentCheckout(deps, body);
        setResult(next);
        return next;
      } finally {
        setLoading(false);
      }
    },
    [deps],
  );

  const reset = useCallback(() => setResult(null), []);

  return { loading, result, create, reset };
}
