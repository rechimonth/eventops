// HITO 90: estado de la papelera de hijos para la UI.
//
// La lógica vive en `trash/childTrash` y `trash/childTrashClient` (puras,
// testeadas); acá se conecta Supabase, se pide un ciclo de sync tras restaurar
// (la fila vuelve por el pull) y se expone el estado.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';
import { getSharedLoop } from '../sync/sharedLoop';
import {
  listDeletedChildren,
  restoreDeletedChild,
  type ChildTrashStore,
} from '../trash/childTrashClient';
import {
  CHILD_LABEL_COLUMN,
  CHILD_TRASH_LIMIT,
  RESTORABLE_CHILD_TABLES,
  childCursorFilter,
  mergeChildTrashPages,
  type ChildTrashCursor,
  type DeletedChild,
  type RestorableChildTable,
} from '../trash/childTrash';

function supabaseChildTrashStore(): ChildTrashStore {
  return {
    list: (table, eventId, limit, cursor) => {
      const base = supabase
        .from(table)
        .select(`id,${CHILD_LABEL_COLUMN[table]},updated_at,last_write_at`)
        .eq('event_id', eventId)
        .eq('is_deleted', true);
      const filter = cursor ? childCursorFilter(cursor) : null;
      if (cursor && !filter) throw new Error('invalid child trash cursor');
      const filtered = filter ? base.or(filter) : base;
      return Promise.resolve(
        filtered
          .order('updated_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(Math.min(limit, CHILD_TRASH_LIMIT)),
      );
    },
    restore: (eventId, table, id) =>
      Promise.resolve(
        supabase.rpc('restore_child', {
          p_event_id: eventId,
          p_table: table,
          p_id: id,
        }),
      ),
  };
}

type Cursors = Record<RestorableChildTable, ChildTrashCursor | null>;

function emptyCursors(): Cursors {
  return { guests: null, providers: null, budget_items: null, timeline_nodes: null };
}

export function useChildTrash(eventId: string | null) {
  const store = useMemo(supabaseChildTrashStore, []);
  const [items, setItems] = useState<DeletedChild[]>([]);
  const [cursors, setCursors] = useState<Cursors>(emptyCursors);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!eventId) {
      setItems([]);
      setCursors(emptyCursors());
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const results = await Promise.all(
        RESTORABLE_CHILD_TABLES.map((table) => listDeletedChildren(store, eventId, table)),
      );
      const failed = results.find((result) => !result.ok);
      if (failed && !failed.ok) {
        // Una sola tabla que falle no se oculta: el organizador tiene que saber
        // que la papelera está incompleta, no creer que no hay nada borrado.
        setError(failed.message);
        setItems([]);
        setCursors(emptyCursors());
        return;
      }
      const next: Cursors = emptyCursors();
      RESTORABLE_CHILD_TABLES.forEach((table, index) => {
        const result = results[index];
        if (result.ok) next[table] = result.nextCursor;
      });
      setItems(results.flatMap((result) => (result.ok ? result.items : [])));
      setCursors(next);
    } finally {
      setLoading(false);
    }
  }, [eventId, store]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const loadMore = useCallback(async () => {
    if (!eventId || loading || loadingMore) return;
    const pending = RESTORABLE_CHILD_TABLES.filter((table) => cursors[table] !== null);
    if (pending.length === 0) return;

    setLoadingMore(true);
    setError(null);
    try {
      const results = await Promise.all(
        pending.map((table) => listDeletedChildren(store, eventId, table, cursors[table])),
      );
      const failed = results.find((result) => !result.ok);
      if (failed && !failed.ok) {
        setError(failed.message);
        return;
      }
      const next: Cursors = { ...cursors };
      const incoming: DeletedChild[] = [];
      pending.forEach((table, index) => {
        const result = results[index];
        if (!result.ok) return;
        next[table] = result.nextCursor;
        incoming.push(...result.items);
      });
      // El keyset no tiene offsets que se desplacen: la posición del organizador
      // se conserva aunque haya restaurado una fila entre páginas.
      setItems((previous) => mergeChildTrashPages(previous, incoming));
      setCursors(next);
    } finally {
      setLoadingMore(false);
    }
  }, [cursors, eventId, loading, loadingMore, store]);

  const restore = useCallback(
    async (table: RestorableChildTable, id: string) => {
      if (!eventId) return false;
      setRestoring(id);
      setError(null);
      setNotice(null);
      try {
        const result = await restoreDeletedChild(store, eventId, table, id);
        if (!result.ok) {
          setError(result.message);
          return false;
        }
        setNotice(result.message);
        setItems((previous) => previous.filter((item) => item.id !== id));
        // El servidor ya marcó la fila como viva (0030); sin este pull no vuelve
        // a la lista del evento hasta el ciclo periódico.
        try {
          await getSharedLoop().syncNow();
        } catch {
          // El sync publica su estado en el semáforo; la restauración ya está.
        }
        return true;
      } finally {
        setRestoring(null);
      }
    },
    [eventId, store],
  );

  return {
    items,
    loading,
    loadingMore,
    restoring,
    error,
    notice,
    hasMore: RESTORABLE_CHILD_TABLES.some((table) => cursors[table] !== null),
    refresh,
    loadMore,
    restore,
  };
}
