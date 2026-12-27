// HITO 82: "Actualizar cobros" en el panel COBROS.
//
// Pide un pull dirigido a `payments` (`refreshPayments`, una tabla y sin push)
// en vez de esperar el ciclo periódico. La deduplicación de toques repetidos usa
// `createSingleFlight`: dos toques seguidos comparten la corrida en vuelo en
// lugar de encolar dos sincronizaciones.
//
// La interpretación del resultado vive en `payments/refresh` (pura y testeada);
// acá sólo se encadena el pull y se expone el estado.

import { useCallback, useMemo, useState } from 'react';
import { createSingleFlight } from '../sync/singleFlight';
import { refreshOutcomeOf, type RefreshOutcome } from '../payments/refresh';
import { refreshPayments } from '../sync/syncEngine';

export function usePaymentsRefresh() {
  const flight = useMemo(() => createSingleFlight<RefreshOutcome>(), []);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<RefreshOutcome | null>(null);

  const refresh = useCallback(async (): Promise<RefreshOutcome> => {
    setRunning(true);
    try {
      const next = await flight.run(async () => {
        try {
          return refreshOutcomeOf(await refreshPayments());
        } catch (error) {
          // `refreshPayments` clasifica el fallo; un error inesperado tampoco
          // puede dejar el panel sin explicación.
          return {
            ok: false,
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
          } as RefreshOutcome;
        }
      });
      setOutcome(next);
      return next;
    } finally {
      setRunning(false);
    }
  }, [flight]);

  const reset = useCallback(() => setOutcome(null), []);

  return { running, outcome, refresh, reset };
}
