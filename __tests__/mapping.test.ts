import {
  DATE_COLUMNS,
  NUMBER_COLUMNS,
  SYNC_TABLES,
  TABLE_COLUMNS,
  LOCAL_OPTIONAL_COLUMNS,
  PUSH_OMITS_WHEN_NULL,
  PULL_TOLERATES_NULL,
  isoToMs,
  localToRemote,
  maxUpdatedAtMs,
  msToIso,
  normalizeTaxRate,
  remoteToLocal,
  splitRemoteRows,
  type SyncTable,
} from '../src/sync/mapping';
import { schema } from '../src/db/watermelonSchema';

const ISO = '2024-01-01T00:00:00.000Z';
const MS = 1704067200000; // Date.UTC(2024, 0, 1)

describe('conversión de timestamps ISO <-> epoch ms', () => {
  test('isoToMs y msToIso son inversos', () => {
    expect(isoToMs(ISO)).toBe(MS);
    expect(msToIso(MS)).toBe(ISO);
  });

  test('acepta ya un número / null y entradas inválidas', () => {
    expect(isoToMs(MS)).toBe(MS);
    expect(isoToMs(null)).toBeNull();
    expect(isoToMs('no-es-fecha')).toBeNull();
    expect(msToIso(null)).toBeNull();
    expect(msToIso('no-es-fecha')).toBeNull();
  });
});

describe('remoteToLocal (Supabase -> Watermelon)', () => {
  test('convierte timestamptz a epoch ms y respeta tipos', () => {
    const local = remoteToLocal('events', {
      id: 'e1',
      owner_id: 'u1',
      name: 'Boda',
      event_date: ISO,
      venue_lat: '12.5',
      guest_count: '150',
      is_deleted: false,
      created_at: ISO,
      updated_at: ISO,
      last_write_at: ISO,
      columna_desconocida: 'x',
    });
    expect(local.id).toBe('e1');
    expect(local.event_date).toBe(MS);
    expect(local.created_at).toBe(MS);
    expect(local.updated_at).toBe(MS);
    expect(local.last_write_at).toBe(MS);
    expect(local.venue_lat).toBe(12.5);
    expect(local.guest_count).toBe(150);
    expect(local.is_deleted).toBe(false);
    expect(local).not.toHaveProperty('columna_desconocida');
  });

  test('propaga el tombstone como booleano', () => {
    const local = remoteToLocal('guests', { id: 'g1', is_deleted: true });
    expect(local.is_deleted).toBe(true);
  });
});

describe('tax_rate normalisation (fraction = 21% -> 0.21)', () => {
  test('normaliza porcentajes históricos al leer desde Postgres', () => {
    expect(remoteToLocal('budget_items', { id: 'b1', tax_rate: '21.00' }).tax_rate).toBe(0.21);
    expect(remoteToLocal('budget_items', { id: 'b2', tax_rate: '10.50' }).tax_rate).toBe(0.105);
    expect(remoteToLocal('budget_items', { id: 'b3', tax_rate: '0.2100' }).tax_rate).toBe(0.21);
  });

  test('normaliza filas locales heredadas antes del push', () => {
    expect(localToRemote('budget_items', { id: 'b1', tax_rate: 21 }).tax_rate).toBe(0.21);
    expect(localToRemote('budget_items', { id: 'b2', tax_rate: 10.5 }).tax_rate).toBe(0.105);
    expect(localToRemote('budget_items', { id: 'b3', tax_rate: 0.105 }).tax_rate).toBe(0.105);
  });

  test('rechaza tasas inválidas', () => {
    expect(normalizeTaxRate(21)).toBe(0.21);
    expect(() => normalizeTaxRate(101)).toThrow(RangeError);
    expect(() => normalizeTaxRate(-1)).toThrow(RangeError);
  });
});

describe('localToRemote (Watermelon -> Supabase)', () => {
  test('convierte epoch ms a ISO y aplica el reloj de push', () => {
    const remote = localToRemote(
      'guests',
      {
        id: 'g1',
        event_id: 'e1',
        full_name: 'Ana',
        rsvp_status: 'pending',
        is_deleted: false,
        last_write_at: MS,
        created_at: MS,
        updated_at: MS,
        extra: 'x',
      },
      { now: ISO, writer: 'u1' },
    );
    expect(remote.last_write_at).toBe(ISO);
    expect(remote.created_at).toBe(ISO);
    expect(remote.updated_at).toBe(ISO);
    expect(remote.last_writer).toBe('u1');
    expect(remote).not.toHaveProperty('extra');
  });

  test('el reloj de push no pisa last_write_at (reloj LWW de edición)', () => {
    const pushIso = '2024-06-01T00:00:00.000Z';
    const remote = localToRemote(
      'guests',
      { id: 'g1', full_name: 'Ana', last_write_at: MS },
      { now: pushIso },
    );
    expect(remote.last_write_at).toBe(ISO); // conserva el reloj de edición
    expect(remote.updated_at).toBe(pushIso); // el cursor sí es del push
  });

  test('si la fila no trae last_write_at, se usa el reloj de push', () => {
    const remote = localToRemote('guests', { id: 'g1', full_name: 'Ana' }, { now: ISO });
    expect(remote.last_write_at).toBe(ISO);
    expect(remote.updated_at).toBe(ISO);
  });

  test('el soft delete local viaja como is_deleted = true', () => {
    const remote = localToRemote('providers', { id: 'p1', is_deleted: true }, { now: ISO });
    expect(remote.is_deleted).toBe(true);
    expect(remote.updated_at).toBe(ISO);
    expect(remote.last_write_at).toBe(ISO);
  });

  test('round-trip remoto -> local -> remoto conserva el timestamp', () => {
    const local = remoteToLocal('budget_items', {
      id: 'b1',
      amount: '100.50',
      tax_rate: '21.00',
      created_at: ISO,
      updated_at: ISO,
      last_write_at: ISO,
    });
    const remote = localToRemote('budget_items', local);
    expect(remote.created_at).toBe(ISO);
    expect(remote.updated_at).toBe(ISO);
    expect(remote.last_write_at).toBe(ISO);
    expect(remote.amount).toBe(100.5);
  });
});

describe('splitRemoteRows (pull con tombstones)', () => {
  test('separa creados, actualizados y borrados por is_deleted', () => {
    const rows = [
      { id: 'a', name: 'nuevo', updated_at: ISO, is_deleted: false },
      { id: 'b', name: 'existente', updated_at: ISO, is_deleted: false },
      { id: 'c', name: 'borrado', updated_at: ISO, is_deleted: true },
    ];
    const localIds = new Set(['b']);
    const part = splitRemoteRows('events', rows, localIds);
    expect(part.created.map((r) => r.id)).toEqual(['a']);
    expect(part.updated.map((r) => r.id)).toEqual(['b']);
    expect(part.deleted).toEqual(['c']);
    // Los tombstones no se duplican como filas creadas/actualizadas.
    expect(part.created).toHaveLength(1);
    expect(part.updated).toHaveLength(1);
  });

  test('un borrado remoto de una fila inexistente local se marca deleted', () => {
    const part = splitRemoteRows('guests', [{ id: 'x', is_deleted: true }], new Set());
    expect(part.deleted).toEqual(['x']);
    expect(part.created).toHaveLength(0);
    expect(part.updated).toHaveLength(0);
  });
});

describe('splitRemoteRows (borrados locales pendientes)', () => {
  const alive = { id: 'e1', name: 'remoto', is_deleted: false, updated_at: ISO };

  test('una fila remota viva no resucita un borrado local pendiente', () => {
    const part = splitRemoteRows('events', [alive], new Set(), new Set(['e1']));
    expect(part.created).toHaveLength(0);
    expect(part.updated).toHaveLength(0);
    expect(part.deleted).toHaveLength(0);
  });

  test('el borrado local gana aunque la fila remota parezca más nueva', () => {
    const newer = { ...alive, updated_at: '2030-01-01T00:00:00.000Z' };
    const part = splitRemoteRows('events', [newer], new Set(), new Set(['e1']));
    expect(part.created).toHaveLength(0);
    expect(part.updated).toHaveLength(0);
  });

  test('otras filas del mismo pull sí se aplican', () => {
    const rows = [alive, { id: 'e2', name: 'otro', is_deleted: false, updated_at: ISO }];
    const part = splitRemoteRows('events', rows, new Set(), new Set(['e1']));
    expect(part.created.map((r) => r.id)).toEqual(['e2']);
  });

  test('un tombstone remoto de un borrado local sigue viajando como deleted', () => {
    const part = splitRemoteRows(
      'events',
      [{ id: 'e1', is_deleted: true, updated_at: ISO }],
      new Set(),
      new Set(['e1']),
    );
    expect(part.deleted).toEqual(['e1']);
    expect(part.created).toHaveLength(0);
  });

  test('sin borrados locales el comportamiento no cambia', () => {
    const part = splitRemoteRows('events', [alive], new Set(['e1']));
    expect(part.updated.map((r) => r.id)).toEqual(['e1']);
  });
});

describe('maxUpdatedAtMs (marca de agua del pull)', () => {
  test('toma el mayor updated_at y devuelve 0 sin filas', () => {
    const later = '2024-01-02T00:00:00.000Z';
    expect(maxUpdatedAtMs([{ updated_at: ISO }, { updated_at: later }])).toBe(
      Date.parse(later),
    );
    expect(maxUpdatedAtMs([])).toBe(0);
  });
});

describe('paridad mapping <-> watermelonSchema', () => {
  const schemaColumns = (table: string): string[] =>
    (schema.tables as unknown as Record<string, { columnArray: { name: string }[] }>)[table]
      .columnArray.map((c) => c.name);

  test.each([...SYNC_TABLES])('%s: TABLE_COLUMNS coincide con el esquema local', (table) => {
    const mapped = new Set(TABLE_COLUMNS[table as SyncTable].filter((c) => c !== 'id'));
    expect(mapped).toEqual(new Set(schemaColumns(table)));
    expect(TABLE_COLUMNS[table as SyncTable]).toContain('id');
  });

  test('toda columna de fecha o numérica aparece en alguna tabla', () => {
    const all = new Set(SYNC_TABLES.flatMap((t) => TABLE_COLUMNS[t as SyncTable]));
    for (const c of [...DATE_COLUMNS, ...NUMBER_COLUMNS]) {
      expect(all.has(c)).toBe(true);
    }
  });

  // HITO 104: el contrato de nulabilidad local no puede desincronizarse del
  // esquema real; el guard de paridad remoto lo usa para detectar columnas
  // opcionales localmente que el servidor exige NOT NULL (23502 en el push).
  test.each([...SYNC_TABLES])('%s: LOCAL_OPTIONAL_COLUMNS coincide con isOptional', (table) => {
    const schemaOptional = (
      schema.tables as unknown as Record<
        string,
        { columnArray: { name: string; isOptional: boolean }[] }
      >
    )[table]
      .columnArray.filter((c) => c.isOptional)
      .map((c) => c.name)
      .sort();
    expect([...LOCAL_OPTIONAL_COLUMNS[table as SyncTable]].sort()).toEqual(schemaOptional);
  });

  // Las columnas que el push omite cuando son null tienen que existir en el
  // espejo y ser opcionales localmente: si no, la omisión sería un error de
  // tipeo que dejaría de proteger nada.
  test('las columnas omitidas-si-null son opcionales y están espejadas', () => {
    const optional = new Set(SYNC_TABLES.flatMap((t) => LOCAL_OPTIONAL_COLUMNS[t as SyncTable]));
    const mirrored = new Set(SYNC_TABLES.flatMap((t) => TABLE_COLUMNS[t as SyncTable]));
    for (const column of PUSH_OMITS_WHEN_NULL) {
      expect(optional.has(column)).toBe(true);
      expect(mirrored.has(column)).toBe(true);
    }
  });

  test('un invite_slug nulo se omite del push (lo genera el servidor)', () => {
    const payload = localToRemote('guests', {
      id: 'g1',
      event_id: 'e1',
      full_name: 'Sin slug',
      invite_slug: null,
      rsvp_status: 'pending',
    });
    expect('invite_slug' in payload).toBe(false);
    // Un slug real sí viaja.
    const withSlug = localToRemote('guests', {
      id: 'g2',
      event_id: 'e1',
      full_name: 'Con slug',
      invite_slug: 'abc123',
      rsvp_status: 'pending',
    });
    expect(withSlug.invite_slug).toBe('abc123');
  });

  // HITO 105: la excepción de pull sólo puede nombrar columnas que el modelo
  // local exige y que están espejadas. Si no, sería una entrada muerta que
  // taparía un hazard nuevo.
  test('las excepciones de pull nombran columnas requeridas y espejadas', () => {
    const mirrored = new Set(SYNC_TABLES.flatMap((t) => TABLE_COLUMNS[t as SyncTable]));
    for (const table of SYNC_TABLES) {
      const optional = new Set(LOCAL_OPTIONAL_COLUMNS[table as SyncTable]);
      for (const column of PULL_TOLERATES_NULL[table as SyncTable]) {
        expect(optional.has(column)).toBe(false);
        expect(mirrored.has(column)).toBe(true);
      }
    }
  });

  // ...y la compensación tiene que existir de verdad: el null remoto no puede
  // llegar a la fila local de una columna que WatermelonDB declara obligatoria.
  test('audit_logs.created_at nulo se compensa en el pull', () => {
    const local = remoteToLocal('audit_logs', {
      id: 'a1',
      event_id: 'e1',
      actor: 'u1',
      action: 'UPDATE',
      entity: 'guests',
      entity_id: 'g1',
      created_at: null,
      updated_at: ISO,
    });
    expect(local.created_at).toBe(MS);
    // Sin `updated_at` tampoco queda nulo (cae a epoch).
    const noClock = remoteToLocal('audit_logs', {
      id: 'a2',
      created_at: null,
      updated_at: null,
    });
    expect(noClock.created_at).toBe(0);
    expect(noClock.updated_at).toBe(0);
  });
});
