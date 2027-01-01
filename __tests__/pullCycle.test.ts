import { SYNC_TABLES, type RawRow } from '../src/sync/mapping';
import {
  LAST_PULLED_AT_KEY,
  buildPullCycle,
  readLastPulledAt,
  type LocalCursorStore,
  type PullCycleDeps,
} from '../src/sync/pullCycle';
import { PAYMENTS_SCOPE } from '../src/sync/pullScope';
import type { PullPageRequest } from '../src/sync/pullPager';

// HITO 81: el armado del pull con una fuente de páginas falsa. Sin base ni red:
// se comprueba QUÉ tablas consulta y QUÉ cursor devuelve, que son justo las dos
// cosas que un pull dirigido no puede hacer como un ciclo completo.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const T1 = T0 + 60_000;

function fakeDeps(rowsByTable: Record<string, RawRow[]>) {
  const queried: string[] = [];
  const requests: Array<{ table: string; request: PullPageRequest }> = [];
  const deps: PullCycleDeps = {
    pageSource: async (table, request) => {
      queried.push(table);
      requests.push({ table, request });
      const ordered = [...(rowsByTable[table] ?? [])].sort(
        (a, b) => Number(a.updated_at ?? 0) - Number(b.updated_at ?? 0),
      );
      const after = request.after;
      return ordered
        .filter((row) => Number(row.updated_at ?? 0) >= request.sinceMs)
        .filter((row) => {
          if (!after) return true;
          const ms = Number(row.updated_at ?? 0);
          const at = Date.parse(after.updatedAt);
          return ms !== at ? ms > at : String(row.id) > after.id;
        })
        .slice(0, request.limit);
    },
    localStateFor: () => ({
      fetchLocalIds: async () => [],
      fetchDeletedIds: async () => [],
    }),
  };
  return { deps, queried, requests };
}

function payment(id: string, updatedAt: number): RawRow {
  return {
    id,
    event_id: 'e1',
    status: 'approved',
    amount: 100,
    currency: 'ARS',
    updated_at: updatedAt,
  };
}

describe('buildPullCycle', () => {
  it('el ciclo completo consulta las siete tablas en el orden del esquema', async () => {
    const { deps, queried } = fakeDeps({});
    await buildPullCycle(deps, { lastPulledAt: null, startedAtMs: T1, scope: null });
    expect(queried).toEqual(SYNC_TABLES);
  });

  it('el pull dirigido consulta una sola tabla', async () => {
    const { deps, queried } = fakeDeps({ payments: [payment('p1', T1)] });
    const cycle = await buildPullCycle(deps, {
      lastPulledAt: T0,
      startedAtMs: T1,
      scope: PAYMENTS_SCOPE,
    });
    // La segunda request es la página vacía que cierra el paginador.
    expect(Array.from(new Set(queried))).toEqual(['payments']);
    expect(cycle.tables).toEqual(['payments']);
    expect(cycle.changes.payments.created.map((r) => r.id)).toEqual(['p1']);
  });

  it('el pull dirigido devuelve el cursor anterior, no el máximo visto', async () => {
    const { deps } = fakeDeps({ payments: [payment('p1', T1)] });
    const cycle = await buildPullCycle(deps, {
      lastPulledAt: T0,
      startedAtMs: T1 + 1000,
      scope: PAYMENTS_SCOPE,
    });
    expect(cycle.watermark).toBe(T1);
    expect(cycle.timestamp).toBe(T0);
  });

  it('el ciclo completo devuelve el máximo visto acotado al inicio del pull', async () => {
    const { deps } = fakeDeps({ guests: [{ id: 'g1', event_id: 'e1', updated_at: T1 }] });
    const cycle = await buildPullCycle(deps, { lastPulledAt: null, startedAtMs: T1 - 1, scope: null });
    expect(cycle.timestamp).toBe(T1 - 1);
  });

  it('pide desde la ventana de solape, no desde el cursor exacto', async () => {
    const { deps, requests } = fakeDeps({});
    await buildPullCycle(deps, { lastPulledAt: T0, startedAtMs: T1, scope: null });
    const first = requests[0];
    expect(first.request.sinceMs).toBe(T0 - 5 * 60 * 1000);
  });

  it('pagina hasta la primera página vacía', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => payment(`p${i}`, T1));
    const { deps, requests } = fakeDeps({ payments: rows });
    const cycle = await buildPullCycle(deps, {
      lastPulledAt: T0,
      startedAtMs: T1,
      scope: PAYMENTS_SCOPE,
    });
    expect(cycle.changes.payments.created).toHaveLength(3);
    // La segunda página se pide desde la última fila leída (cursor keyset) y
    // cierra en la página vacía.
    expect(requests.map((r) => r.request.after?.id ?? null)).toEqual([null, 'p2']);
  });
});

describe('readLastPulledAt', () => {
  it('lee el cursor con la clave de WatermelonDB', async () => {
    const seen: string[] = [];
    const store: LocalCursorStore = {
      getLocal: async (key) => {
        seen.push(key);
        return String(T0);
      },
    };
    expect(await readLastPulledAt(store)).toBe(T0);
    expect(seen).toEqual([LAST_PULLED_AT_KEY]);
  });

  it('sin sync previo devuelve null (no 0)', async () => {
    expect(await readLastPulledAt({ getLocal: async () => undefined })).toBeNull();
    expect(await readLastPulledAt({ getLocal: async () => '' })).toBeNull();
    expect(await readLastPulledAt({ getLocal: async () => '0' })).toBeNull();
    expect(await readLastPulledAt({ getLocal: async () => 'no-es-un-numero' })).toBeNull();
  });

  it('si el adaptador falla, se comporta como primer sync', async () => {
    const store: LocalCursorStore = {
      getLocal: async () => {
        throw new Error('adapter roto');
      },
    };
    expect(await readLastPulledAt(store)).toBeNull();
  });
});
