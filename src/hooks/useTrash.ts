// HITO 88: estado de la papelera para la UI.
//
// La lógica vive en `trash/trash` y `trash/trashClient` (puras, testeadas); acá
// se conecta el cliente de Supabase, se pide un ciclo de sync tras restaurar
// (el evento y sus hijos vuelven por el pull) y se expone el estado.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';
import { getSharedLoop } from '../sync/sharedLoop';
import { listDeletedEvents, restoreDeletedEvent, type TrashStore } from '../trash/trashClient';
import { TRASH_LIMIT, type TrashEvent } from '../trash/trash';

function supabaseTrashStore(): TrashStore {
  return {
    list: (limit) =>
      Promise.resolve(
        supabase
          .from('events')
          .select('id,name,event_date,updated_at')
          .eq('is_deleted', true)
          .order('updated_at', { ascending: false })
          .limit(Math.min(limit, TRASH_LIMIT)),
      ),
    restore: (id) => Promise.resolve(supabase.rpc('restore_event', { p_event_id: id })),
  };
}

export function useTrash() {
  const store = useMemo(supabaseTrashStore, []);
  const [events, setEvents] = useState<TrashEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await listDeletedEvents(store);
      if (result.ok) setEvents(result.events);
      else setError(result.message);
    } finally {
      setLoading(false);
    }
  }, [store]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const restore = useCallback(
    async (eventId: string) => {
      setRestoring(eventId);
      setError(null);
      setNotice(null);
      try {
        const result = await restoreDeletedEvent(store, eventId);
        if (!result.ok) {
          setError(result.message);
          return false;
        }
        setNotice(result.message);
        // El servidor ya restauró el evento y sus hijos (0029). Sin este pull
        // el organizador seguiría viendo "Sin eventos todavía" hasta el
        // siguiente ciclo periódico.
        try {
          await getSharedLoop().syncNow();
        } catch {
          // El sync publica su propio estado en el semáforo; la restauración
          // del servidor ya está hecha y llega en el próximo pull.
        }
        await refresh();
        return true;
      } finally {
        setRestoring(null);
      }
    },
    [refresh, store],
  );

  return { events, loading, restoring, error, notice, refresh, restore };
}
