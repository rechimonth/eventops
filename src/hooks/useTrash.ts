// HITO 88: estado de la papelera para la UI.
//
// La lógica vive en `trash/trash` y `trash/trashClient` (puras, testeadas); acá
// se conecta el cliente de Supabase, se pide un ciclo de sync tras restaurar
// (el evento y sus hijos vuelven por el pull) y se expone el estado.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';
import { getSharedLoop } from '../sync/sharedLoop';
import { listDeletedEvents, restoreDeletedEvent, type TrashStore } from '../trash/trashClient';
import {
  mergeTrashPages,
  TRASH_LIMIT,
  trashCursorFilter,
  type TrashCursor,
  type TrashEvent,
} from '../trash/trash';

function supabaseTrashStore(): TrashStore {
  return {
    list: (limit, cursor) => {
      const base = supabase
        .from('events')
        .select('id,name,event_date,updated_at')
        .eq('is_deleted', true);
      const filter = cursor ? trashCursorFilter(cursor) : null;
      if (cursor && !filter) throw new Error('invalid trash cursor');
      const filtered = filter ? base.or(filter) : base;
      return Promise.resolve(
        filtered
          .order('updated_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(Math.min(limit, TRASH_LIMIT)),
      );
    },
    restore: (id) => Promise.resolve(supabase.rpc('restore_event', { p_event_id: id })),
  };
}

export function useTrash() {
  const store = useMemo(supabaseTrashStore, []);
  const [events, setEvents] = useState<TrashEvent[]>([]);
  const [nextCursor, setNextCursor] = useState<TrashCursor | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await listDeletedEvents(store, null);
      if (result.ok) {
        setEvents(result.events);
        setNextCursor(result.nextCursor);
      } else {
        setError(result.message);
      }
    } finally {
      setLoading(false);
    }
  }, [store]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loading || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const result = await listDeletedEvents(store, nextCursor);
      if (result.ok) {
        setEvents((previous) => mergeTrashPages(previous, result.events));
        setNextCursor(result.nextCursor);
      } else {
        setError(result.message);
      }
    } finally {
      setLoadingMore(false);
    }
  }, [loading, loadingMore, nextCursor, store]);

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
        // El keyset sigue siendo válido al quitar la fila restaurada: no hay
        // offsets que se desplacen, así que la posición del organizador se
        // conserva en vez de volver a la primera página.
        setEvents((previous) => previous.filter((event) => event.id !== eventId));
        // El servidor ya restauró el evento y sus hijos (0029). Sin este pull
        // el organizador seguiría viendo "Sin eventos todavía" hasta el
        // siguiente ciclo periódico.
        try {
          await getSharedLoop().syncNow();
        } catch {
          // El sync publica su propio estado en el semáforo; la restauración
          // del servidor ya está hecha y llega en el próximo pull.
        }
        return true;
      } finally {
        setRestoring(null);
      }
    },
    [store],
  );

  return {
    events,
    loading,
    loadingMore,
    restoring,
    error,
    notice,
    hasMore: nextCursor !== null,
    refresh,
    loadMore,
    restore,
  };
}
