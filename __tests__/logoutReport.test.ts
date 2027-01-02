import fs from 'fs';
import path from 'path';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DEVICE_USER_KEY } from '../src/auth/deviceIdentity';
import {
  LOGOUT_REPORT_KEY,
  REPORT_MAX_AGE_MS,
  buildLogoutReport,
  clearLogoutReport,
  consumeLogoutReport,
  loadLogoutReport,
  parseLogoutReport,
  saveLogoutReport,
} from '../src/auth/logoutReport';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 48: el cierre de sesión informa qué pasó con el trabajo pendiente.

describe('buildLogoutReport', () => {
  test('un drenaje que vacía la cola es sobrio y en singular/plural correcto', () => {
    const r = buildLogoutReport({ pending: 1 }, { pending: 0 }, 1000);
    expect(r.attempted).toBe(true);
    expect(r.emptied).toBe(true);
    expect(r.tone).toBe('ok');
    expect(r.pendingBefore).toBe(1);
    expect(r.lines).toEqual(['Se enviaron 1 cambio pendientes antes de cerrar sesión.']);

    const many = buildLogoutReport({ pending: 3 }, { pending: 0 }, 1000);
    expect(many.lines).toEqual(['Se enviaron 3 cambios pendientes antes de cerrar sesión.']);
  });

  test('una lectura fallida recuperada informa verificación, no envío', () => {
    const r = buildLogoutReport({ readFailed: true }, {}, 1000);
    expect(r.emptied).toBe(true);
    expect(r.lines).toEqual([
      'Se verificó la cola local antes de cerrar sesión: no había cambios sin enviar.',
    ]);
  });

  test('si queda trabajo sin enviar el tono es de advertencia', () => {
    const r = buildLogoutReport({ pending: 2 }, { pending: 2 }, 1000);
    expect(r.emptied).toBe(false);
    expect(r.tone).toBe('warn');
    expect(r.lines[0]).toBe(
      'No se pudieron enviar 2 cambios al cerrar sesión; se reintentarán al volver a entrar.',
    );
  });

  test('si el drenaje deja la cola ilegible se avisa en vez de fingir éxito', () => {
    const r = buildLogoutReport({ pending: 1 }, { readFailed: true }, 1000);
    expect(r.tone).toBe('warn');
    expect(r.readFailedAfter).toBe(true);
    expect(r.lines[0]).toMatch(/No se pudo verificar la cola local al cerrar sesión/);
  });

  test('la cuarentena se informa aparte sin convertir un cierre limpio en alarma', () => {
    const r = buildLogoutReport({ pending: 1, quarantined: 2 }, { quarantined: 2 }, 1000);
    expect(r.emptied).toBe(true);
    expect(r.tone).toBe('ok');
    expect(r.lines).toEqual([
      'Se enviaron 1 cambio pendientes antes de cerrar sesión.',
      '2 registros en cuarentena requieren revisión manual.',
    ]);
    const one = buildLogoutReport({ pending: 1, quarantined: 1 }, { quarantined: 1 }, 1000);
    expect(one.lines[1]).toBe('1 registro en cuarentena requiere revisión manual.');
  });

  test('normaliza entradas raras y conserva el reloj recibido', () => {
    const r = buildLogoutReport(
      { pending: -5 as unknown as number, quarantined: Number.NaN },
      {},
      1234,
    );
    expect(r.pendingBefore).toBe(0);
    expect(r.quarantined).toBe(0);
    expect(r.at).toBe(1234);
  });
});

describe('persistencia del reporte', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  // HITO 112: el reporte siempre queda sellado con el dueño del dispositivo.
  const OWNER = 'user-a@example.com';
  const asOwner = { deviceUserId: OWNER };

  test('guarda y lee el mismo reporte', async () => {
    const r = buildLogoutReport({ pending: 2 }, { pending: 0 }, Date.now(), OWNER);
    await saveLogoutReport(r);
    expect(await loadLogoutReport(asOwner)).toEqual(r);
  });

  test('consumir lo entrega una sola vez', async () => {
    await saveLogoutReport(buildLogoutReport({ pending: 1 }, {}, Date.now(), OWNER));
    const first = await consumeLogoutReport(asOwner);
    expect(first?.tone).toBe('ok');
    expect(await consumeLogoutReport(asOwner)).toBeNull();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();
  });

  test('un reporte vencido se descarta y se borra', async () => {
    const old = buildLogoutReport({ pending: 1 }, {}, 1000, OWNER);
    await saveLogoutReport(old);
    expect(await loadLogoutReport({ deviceUserId: OWNER, now: 1000 + REPORT_MAX_AGE_MS + 1 })).toBeNull();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();
  });

  test('un json corrupto no rompe la lectura', async () => {
    await AsyncStorage.setItem(LOGOUT_REPORT_KEY, '{no es json');
    expect(await loadLogoutReport(asOwner)).toBeNull();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();
  });

  test('clear deja la clave vacía', async () => {
    await saveLogoutReport(buildLogoutReport({ pending: 1 }, {}, Date.now(), OWNER));
    await clearLogoutReport();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();
  });
});

// HITO 112: el reporte cuenta los cambios sin enviar de UNA persona. El login se
// ve antes de autenticar, así que mostrarlo a otro usuario del mismo teléfono
// filtra datos del inquilino anterior.
describe('propiedad del reporte (HITO 112)', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  test('un reporte de otro usuario no se lee ni se consume, y se borra', async () => {
    await saveLogoutReport(buildLogoutReport({ pending: 3 }, { pending: 3 }, Date.now(), 'a@example.com'));
    expect(await loadLogoutReport({ deviceUserId: 'b@example.com' })).toBeNull();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();

    await saveLogoutReport(buildLogoutReport({ pending: 3 }, { pending: 3 }, Date.now(), 'a@example.com'));
    expect(await consumeLogoutReport({ deviceUserId: 'b@example.com' })).toBeNull();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();
  });

  test('el dueño legítimo sí lo ve', async () => {
    await saveLogoutReport(buildLogoutReport({ pending: 2 }, {}, Date.now(), 'a@example.com'));
    const r = await consumeLogoutReport({ deviceUserId: 'a@example.com' });
    expect(r?.pendingBefore).toBe(2);
  });

  test('un reporte sin dueño no se muestra: no se puede probar que sea nuestro', async () => {
    const r = buildLogoutReport({ pending: 1 }, {}, Date.now());
    await AsyncStorage.setItem(LOGOUT_REPORT_KEY, JSON.stringify({ ...r, owner: null }));
    expect(await consumeLogoutReport({ deviceUserId: 'a@example.com' })).toBeNull();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();
  });

  test('sin marcador de dispositivo tampoco se muestra', async () => {
    await saveLogoutReport(buildLogoutReport({ pending: 1 }, {}, Date.now(), 'a@example.com'));
    expect(await consumeLogoutReport({ deviceUserId: null })).toBeNull();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();
  });

  // Reporte sin dueño + dispositivo sin marcador: la comparación estricta sola
  // los daría por iguales (`null === null`). Los dos términos `!owner` / `!viewer`
  // existen justo para este par; ninguno se puede quitar sin abrir el agujero.
  test('sin dueño y sin marcador tampoco: desconocido no es igual a desconocido', async () => {
    const r = buildLogoutReport({ pending: 5 }, { pending: 5 }, Date.now());
    await AsyncStorage.setItem(LOGOUT_REPORT_KEY, JSON.stringify({ ...r, owner: null }));
    expect(await consumeLogoutReport({ deviceUserId: null })).toBeNull();
    expect(await AsyncStorage.getItem(LOGOUT_REPORT_KEY)).toBeNull();
  });

  test('el dueño se sella al guardar aunque el reporte no lo traiga', async () => {
    await AsyncStorage.setItem(DEVICE_USER_KEY, 'a@example.com');
    await saveLogoutReport(buildLogoutReport({ pending: 1 }, {}, Date.now()));
    const stored = parseLogoutReport(await AsyncStorage.getItem(LOGOUT_REPORT_KEY));
    expect(stored?.owner).toBe('a@example.com');
    expect((await consumeLogoutReport({ deviceUserId: 'a@example.com' }))?.pendingBefore).toBe(1);
  });

  test('el dueño se compara normalizado (espacios y mayúsculas)', async () => {
    await saveLogoutReport(buildLogoutReport({ pending: 1 }, {}, Date.now(), '  A@Example.com '));
    expect(await consumeLogoutReport({ deviceUserId: 'a@example.com' })).not.toBeNull();
  });
});

describe('parseLogoutReport', () => {
  test('rechaza formas que no son un reporte', () => {
    expect(parseLogoutReport(null)).toBeNull();
    expect(parseLogoutReport('')).toBeNull();
    expect(parseLogoutReport('[]')).toBeNull();
    expect(parseLogoutReport('"texto"')).toBeNull();
    expect(parseLogoutReport(JSON.stringify({ attempted: true }))).toBeNull();
  });

  test('acepta un reporte válido y filtra líneas no textuales', () => {
    const raw = JSON.stringify({
      at: 999,
      attempted: true,
      emptied: false,
      pendingBefore: 2,
      pendingAfter: 1,
      quarantined: 1,
      readFailedAfter: true,
      tone: 'warn',
      lines: ['a', '', 42, null, 'b'],
    });
    const r = parseLogoutReport(raw);
    expect(r).not.toBeNull();
    expect(r!.lines).toEqual(['a', 'b']);
    expect(r!.pendingAfter).toBe(1);
    expect(r!.tone).toBe('warn');
  });

  test('recorta mensajes larguísimos', () => {
    const raw = JSON.stringify({
      at: 1,
      attempted: true,
      emptied: true,
      tone: 'ok',
      lines: ['x'.repeat(1000)],
    });
    const r = parseLogoutReport(raw)!;
    expect(r.lines[0].length).toBeLessThanOrEqual(301);
  });
});

describe('cableado del reporte en la app', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  test('el guard de producción persiste el reporte del drenaje', () => {
    const guard = read('src/auth/logoutGuard.ts');
    expect(guard).toMatch(/onDrainReport:\s*async/);
    expect(guard).toMatch(/saveLogoutReport/);
  });

  test('la pantalla de login muestra el reporte una sola vez', () => {
    const login = read('app/(auth)/login.tsx');
    expect(login).toMatch(/consumeLogoutReport/);
    expect(login).toMatch(/drain\.lines\.map/);
  });

  // HITO 112: la guarda de propiedad vive en el módulo puro y el compilador
  // obliga a pasar `deviceUserId`, pero el login podría pasarlo mal (un literal,
  // o `null` fijo) y ningún test de comportamiento lo notaría: se lee el fuente.
  test('el login identifica al dueño del dispositivo antes de leer el reporte', () => {
    const login = read('app/(auth)/login.tsx');
    expect(login).toMatch(/readDeviceUserId/);
    expect(login).toMatch(/consumeLogoutReport\(\{\s*deviceUserId\s*\}\)/);
  });
});
