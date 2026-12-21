// HITO 32: hooks a microservicios IA. Toda la lógica vive en `lib/aiClient`
// (pura y testeada); acá solo se inyectan el token de Supabase y `fetch`.
//
// Un fallo ya no se disfraza de respuesta: el método devuelve `{ok:false,code}`
// y el hook expone `error` para que la UI lo muestre. Los mocks solo se usan si
// el backend no está configurado o si EXPO_PUBLIC_USE_MOCKS=true.

import { useCallback, useMemo, useState } from 'react';
import { requestAi, type AiDeps, type AiError, type AiPath, type AiResult } from '../lib/aiClient';
import { supabase } from '../lib/supabase';

const API = process.env.EXPO_PUBLIC_AI_API ?? '';
const MOCK_AI = (process.env.EXPO_PUBLIC_USE_MOCKS ?? 'false').toLowerCase() === 'true';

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

export interface BoundaryReply {
  options: string | string[];
  mock?: true;
}

export interface ScraperReply {
  query: string;
  hint?: string;
  avgRange?: string;
  provisional?: boolean;
  mock?: true;
}

export interface RsvpChaseReply {
  eventId: string;
  pending?: number;
  sent?: number;
  chased?: number;
  note?: string;
  mock?: true;
}

export function useAIAgents() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<AiError | null>(null);

  const deps = useMemo<AiDeps>(
    () => ({
      apiBase: API,
      useMocks: MOCK_AI,
      getToken: currentToken,
      refreshToken: renewedToken,
      fetch: (url, init) => fetch(url, init),
    }),
    [],
  );

  const run = useCallback(
    async <T,>(path: AiPath, body: Record<string, unknown>): Promise<AiResult<T>> => {
      setLoading(true);
      try {
        const result = await requestAi<T>(deps, path, body);
        setError(result.ok ? null : result);
        return result;
      } finally {
        setLoading(false);
      }
    },
    [deps],
  );

  return {
    loading,
    error,
    resetError: useCallback(() => setError(null), []),
    boundary: (input: string) => run<BoundaryReply>('/ai/boundary', { input }),
    scraper: (query: string) => run<ScraperReply>('/ai/scraper', { query }),
    rsvpChase: (eventId: string) => run<RsvpChaseReply>('/ai/rsvp-chase', { eventId }),
  };
}
