import { DEFAULT_OVERLAP_MS, nextWatermark, pullSinceMs } from '../src/sync/cursor';

const T = Date.parse('2024-06-01T00:00:00.000Z');
const MIN = 60_000;

describe('pullSinceMs (ventana de solape del cursor)', () => {
  test('primer sync (cursor 0) no filtra: devuelve 0', () => {
    expect(pullSinceMs(0)).toBe(0);
    expect(pullSinceMs(undefined)).toBe(0);
    expect(pullSinceMs(null)).toBe(0);
  });

  test('relee una ventana antes del cursor', () => {
    expect(pullSinceMs(T)).toBe(T - DEFAULT_OVERLAP_MS);
    expect(pullSinceMs(T, 10 * MIN)).toBe(T - 10 * MIN);
  });

  test('nunca es negativo', () => {
    expect(pullSinceMs(1 * MIN, 5 * MIN)).toBe(0);
  });

  test('overlap 0 deja el cursor estricto', () => {
    expect(pullSinceMs(T, 0)).toBe(T);
  });
});

describe('nextWatermark (cursor monótono)', () => {
  const iso = (ms: number) => new Date(ms).toISOString();

  test('avanza al mayor updated_at observado', () => {
    expect(nextWatermark(T, [{ updated_at: iso(T + MIN) }])).toBe(T + MIN);
  });

  test('no retrocede si solo llegan filas de la ventana de solape', () => {
    expect(nextWatermark(T, [{ updated_at: iso(T - MIN) }])).toBe(T);
  });

  test('sin filas conserva el cursor', () => {
    expect(nextWatermark(T, [])).toBe(T);
    expect(nextWatermark(0, [])).toBe(0);
  });

  test('la ventana de solape recupera un commit fuera de orden', () => {
    // Un commit tardío deja una fila con updated_at 1 min antes del cursor.
    const lateUpdatedAt = Date.parse(iso(T - MIN));
    const strictSince = pullSinceMs(T, 0);
    const windowSince = pullSinceMs(T);
    const included = (since: number) => lateUpdatedAt > since;
    expect(included(strictSince)).toBe(false); // cursor estricto la pierde
    expect(included(windowSince)).toBe(true); // con solape se recupera
  });
});
