// Guarda de la matriz de verificación (`scripts/verify-all.mjs`).
//
// El runner exporta `STEPS` y `plan()` como "puros y testeables", pero hasta ahora
// no había ninguna prueba: el comentario del propio archivo afirmaba que este test
// existía y no existía. Sin él, un `script` inventado en `STEPS` sólo se descubre
// al correr la matriz completa (minutos) y el salto de PostgreSQL —el único paso
// que puede dar un verde falso— no estaba cubierto.
//
// Se verifica por la interfaz real (`--plan`, que resuelve la matriz sin ejecutar
// nada) en vez de importar el `.mjs`: mismo camino que usa quien lo corre.

import { execFileSync } from 'child_process';
import { readdirSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const pkg = require(join(ROOT, 'package.json'));

interface PlannedStep {
  name: string;
  script: string;
  run: boolean;
  skipReason: string | null;
}

function plan(args: string[], env: Record<string, string> = {}): PlannedStep[] {
  const out = execFileSync(process.execPath, [join(ROOT, 'scripts/verify-all.mjs'), '--plan', ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return JSON.parse(out);
}

describe('verify:all — matriz de verificación', () => {
  const withPg = plan([], { EVENTOPS_USE_EXTERNAL_PG: 'true' });

  test('todo paso apunta a un script que existe en package.json', () => {
    const missing = withPg.filter((s) => !pkg.scripts[s.script]).map((s) => `${s.name} -> ${s.script}`);
    expect(missing).toEqual([]);
  });

  test('los nombres de paso son únicos', () => {
    const names = withPg.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test('el chequeo de rama corre primero', () => {
    expect(withPg[0]).toEqual({ name: 'preflight', script: 'preflight', run: true, skipReason: null });
  });

  test('con PostgreSQL disponible corre todo, incluido RLS', () => {
    expect(withPg.filter((s) => !s.run)).toEqual([]);
    expect(withPg.map((s) => s.name)).toContain('rls:pg');
  });

  test('--no-pg saltea RLS con motivo explícito y no saltea nada más', () => {
    const planned = plan(['--no-pg']);
    const skipped = planned.filter((s) => !s.run);
    expect(skipped.map((s) => s.name)).toEqual(['rls:pg']);
    expect(skipped[0].skipReason).toContain('--no-pg');
    // El resto de la matriz no depende de un servidor: debe correr igual.
    expect(planned.filter((s) => s.run).map((s) => s.name)).toEqual(
      planned.map((s) => s.name).filter((n) => n !== 'rls:pg')
    );
  });

  test('la suite RLS principal está en la matriz y no se puede saltear', () => {
    // HITO 110: `test:rls` (PGlite, ~294 aserciones) es la guarda de
    // aislamiento entre inquilinos y corría sólo si alguien la invocaba a mano.
    // PGlite va embebido en Node: no hay excusa de servidor para omitirla, así
    // que debe estar planeada tanto con PostgreSQL como con --no-pg.
    for (const planned of [withPg, plan(['--no-pg'])]) {
      const rls = planned.find((s) => s.name === 'rls');
      expect(rls).toBeDefined();
      expect(rls!.script).toBe('test:rls');
      expect(rls!.run).toBe(true);
      expect(rls!.skipReason ?? null).toBeNull();
    }
  });

  test('un paso salteado nunca se reporta como aprobado', () => {
    for (const step of plan(['--no-pg'])) {
      if (!step.run) expect(step.skipReason).toBeTruthy();
    }
  });

  test('ninguna suite de lógica queda fuera de la matriz', () => {
    // HITO 112: una guarda que no se ejecuta no protege nada. Las suites `.wm`
    // van por `test:sync:wm`; el resto tiene que estar nombrada en `test:logic`.
    const logica: string = pkg.scripts['test:logic'];
    const fuera = (readdirSync(join(ROOT, '__tests__')) as string[])
      .filter((f) => /\.test\.tsx?$/.test(f) && !/\.wm\.test\.tsx?$/.test(f))
      .filter((f) => !logica.includes(`__tests__/${f}`));
    expect(fuera).toEqual([]);
  });
});
