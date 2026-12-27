import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  LAST_SYNC_KEY,
  formatLastSync,
  parseLastSyncAt,
  readLastSyncAt,
  recordLastSyncAt,
} from '../src/sync/lastSync';
import { TENANT_STORAGE_KEYS } from '../src/db/localTenant';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 84: frescura de la sincronización. Cubre el parseo defensivo, el texto
// relativo (incluido el caso de reloj adelantado) y el ciclo real de disco.

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('parseLastSyncAt', () => {
  it('acepta ms válidos (número o string) y los normaliza a entero', () => {
    expect(parseLastSyncAt(NOW)).toBe(NOW);
    expect(parseLastSyncAt(String(NOW))).toBe(NOW);
    expect(parseLastSyncAt(String(NOW) + '.9')).toBe(NOW);
  });

  it('rechaza ausente, corrupto o no positivo', () => {
    for (const bad of [null, undefined, '', 'abc', 0, -5, Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
      expect(parseLastSyncAt(bad)).toBeNull();
    }
  });
});

describe('formatLastSync', () => {
  it('sin registro dice la verdad', () => {
    expect(formatLastSync(null, NOW)).toBe('sin sincronizar todavía');
    expect(formatLastSync(0, NOW)).toBe('sin sincronizar todavía');
  });

  it('reloj adelantado (timestamp futuro) no inventa frescura', () => {
    expect(formatLastSync(NOW + MIN, NOW)).toBe('recién');
  });

  it('menos de un minuto es "hace unos segundos"', () => {
    expect(formatLastSync(NOW - 1, NOW)).toBe('hace unos segundos');
    expect(formatLastSync(NOW - (MIN - 1), NOW)).toBe('hace unos segundos');
  });

  it('minutos, horas y días', () => {
    expect(formatLastSync(NOW - MIN, NOW)).toBe('hace 1 min');
    expect(formatLastSync(NOW - 59 * MIN, NOW)).toBe('hace 59 min');
    expect(formatLastSync(NOW - 60 * MIN, NOW)).toBe('hace 1 h');
    expect(formatLastSync(NOW - 23 * 60 * MIN, NOW)).toBe('hace 23 h');
    expect(formatLastSync(NOW - 24 * 60 * MIN, NOW)).toBe('hace 1 d');
    expect(formatLastSync(NOW - 3 * 24 * 60 * MIN, NOW)).toBe('hace 3 d');
  });
});

describe('persistencia del último pull', () => {
  it('sin registro previo devuelve null', async () => {
    expect(await readLastSyncAt()).toBeNull();
  });

  it('guarda y recupera el instante (sobrevive como string en disco)', async () => {
    await recordLastSyncAt(NOW);
    expect(await AsyncStorage.getItem(LAST_SYNC_KEY)).toBe(String(NOW));
    expect(await readLastSyncAt()).toBe(NOW);
  });

  it('un valor corrupto en disco se trata como "nunca"', async () => {
    await AsyncStorage.setItem(LAST_SYNC_KEY, 'no-es-un-numero');
    expect(await readLastSyncAt()).toBeNull();
  });

  it('el registro es por inquilino: se purga al cambiar de usuario', () => {
    // Aislamiento local (HITO 44): la frescura de A no debe verse con B.
    expect(TENANT_STORAGE_KEYS).toContain(LAST_SYNC_KEY);
  });
});
