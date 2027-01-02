import fs from 'fs';
import path from 'path';
import {
  DEVICE_SCOPED_STORAGE_KEYS,
  TENANT_STORAGE_KEYS,
  TENANT_STORAGE_PREFIXES,
} from '../src/db/localTenant';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// HITO 112: ninguna clave de AsyncStorage puede nacer sin clasificar.
//
// `LOGOUT_REPORT_KEY` guardaba un recuento de la cola de una persona y no estaba
// en `TENANT_STORAGE_KEYS`, así que sobrevivía a la purga. Se podía detectar sin
// ejecutar la app: la clave existía en el código y no estaba en ninguna lista.
// Esta guarda hace esa comprobación para toda clave `@eventops/…`, en las dos
// direcciones (una clave nueva sin clasificar falla, y una declaración que ya no
// existe también), para que una excepción vieja no tape un riesgo nuevo.

const SOURCE_ROOTS = ['src', 'app'];
const KEY_LITERAL = /'(@eventops\/[^']*)'/g;

function sourceFiles(dir: string): string[] {
  const abs = path.join(process.cwd(), dir);
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...sourceFiles(rel));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

/** Todas las claves `@eventops/…` que aparecen literalmente en el código. */
function declaredInSource(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of SOURCE_ROOTS.flatMap(sourceFiles)) {
    const text = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
    for (const match of text.matchAll(KEY_LITERAL)) {
      const key = match[1];
      const files = found.get(key) ?? [];
      if (!files.includes(file)) files.push(file);
      found.set(key, files);
    }
  }
  return found;
}

const tenantKeys = new Set(TENANT_STORAGE_KEYS);
const tenantPrefixes = TENANT_STORAGE_PREFIXES;
const deviceScoped = new Set(DEVICE_SCOPED_STORAGE_KEYS.map((entry) => entry.key));

function isClassified(key: string): boolean {
  return (
    tenantKeys.has(key) ||
    deviceScoped.has(key) ||
    tenantPrefixes.some((prefix) => key === prefix || key.startsWith(prefix))
  );
}

describe('inventario de claves de almacenamiento (HITO 112)', () => {
  const source = declaredInSource();

  test('el escaneo encuentra claves (no está midiendo el vacío)', () => {
    expect(source.size).toBeGreaterThanOrEqual(10);
    expect([...source.keys()]).toContain('@eventops/retry-queue');
  });

  test('toda clave @eventops/… del código está clasificada', () => {
    const unclassified = [...source.entries()]
      .filter(([key]) => !isClassified(key))
      .map(([key, files]) => `${key} (${files.join(', ')})`);
    expect(unclassified).toEqual([]);
  });

  test('ninguna clasificación es obsoleta: toda clave declarada existe en el código', () => {
    const stale = [...tenantKeys, ...deviceScoped]
      .filter((key) => !source.has(key))
      .map((key) => key);
    expect(stale).toEqual([]);
  });

  test('cada excepción de dispositivo explica por qué no es de inquilino', () => {
    for (const entry of DEVICE_SCOPED_STORAGE_KEYS) {
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });

  test('las claves de inquilino no se declaran además como de dispositivo', () => {
    const overlap = [...tenantKeys].filter((key) => deviceScoped.has(key));
    expect(overlap).toEqual([]);
  });

  // La clave que motivó la guarda: si alguien la saca de la lista de inquilino,
  // el reporte vuelve a sobrevivir a un cambio de usuario.
  test('el reporte de cierre es dato de inquilino', () => {
    expect(TENANT_STORAGE_KEYS).toContain('@eventops/last-logout-report');
  });
});
