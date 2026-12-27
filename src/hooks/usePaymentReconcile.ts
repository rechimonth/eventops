// HITO 78: hook que inyecta sesión y `fetch` en `reconcileEventPayments`.
//
// La lógica vive en `lib/paymentsClient` (pura y testeada); acá sólo se obtiene
// el access token de Supabase y se expone el estado para la UI.

import { useCallback, useMemo, useState } from 'react';
import {
  reconcileEventPayments,
  type CheckoutDeps,
  type ReconcileClientResult,
} from '../lib/paymentsClient';
import type { ReconcileRequestBody } from '../payments/reconcile';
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

export function usePaymentReconcile() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ReconcileClientResult | null>(null);

  const deps = useMemo<CheckoutDeps>(
    () => ({
      apiBase: API_BASE,
      getToken: currentToken,
      refreshToken: renewedToken,
      fetch: (url, init) => fetch(url, init),
    }),
    [],
  );

  const reconcile = useCallback(
    async (body: ReconcileRequestBody): Promise<ReconcileClientResult> => {
      setLoading(true);
      try {
        const next = await reconcileEventPayments(deps, body);
        setResult(next);
        return next;
      } finally {
        setLoading(false);
      }
    },
    [deps],
  );

  const reset = useCallback(() => setResult(null), []);

  return { loading, result, reconcile, reset };
}
