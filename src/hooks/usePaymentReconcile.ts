// HITO 78: hook que inyecta sesión y `fetch` en `reconcileEventPayments`.
// HITO 80: después de conciliar con cobros nuevos, refresca el espejo local
// (`refreshPayments`) para que el panel los muestre sin esperar al pull periódico.
// HITO 81: el refresco es dirigido a `payments` (una tabla, sin push) en vez de
// un ciclo completo.
//
// La lógica vive en `lib/paymentsClient` y `payments/refresh` (puras y
// testeadas); acá sólo se obtiene el access token, se encadena el pull y se
// expone el estado para la UI.

import { useCallback, useMemo, useState } from 'react';
import {
  reconcileEventPayments,
  type CheckoutDeps,
  type ReconcileClientResult,
} from '../lib/paymentsClient';
import type { ReconcileRequestBody } from '../payments/reconcile';
import {
  refreshOutcomeOf,
  shouldRefreshAfterReconcile,
  type RefreshOutcome,
} from '../payments/refresh';
import { refreshPayments } from '../sync/syncEngine';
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
  const [refreshing, setRefreshing] = useState(false);
  const [result, setResult] = useState<ReconcileClientResult | null>(null);
  const [refresh, setRefresh] = useState<RefreshOutcome | null>(null);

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
      setRefresh(null);
      try {
        const next = await reconcileEventPayments(deps, body);
        setResult(next);
        if (next.ok && shouldRefreshAfterReconcile(next.data)) {
          setRefreshing(true);
          try {
            setRefresh(refreshOutcomeOf(await refreshPayments()));
          } catch (error) {
            // `refreshPayments` no debería lanzar (clasifica el fallo), pero un
            // error inesperado no puede dejar el panel sin explicación.
            setRefresh({
              ok: false,
              status: 'error',
              message: error instanceof Error ? error.message : String(error),
            });
          } finally {
            setRefreshing(false);
          }
        }
        return next;
      } finally {
        setLoading(false);
      }
    },
    [deps],
  );

  const reset = useCallback(() => {
    setResult(null);
    setRefresh(null);
  }, []);

  return { loading, refreshing, result, refresh, reconcile, reset };
}
