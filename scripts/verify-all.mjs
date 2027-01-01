#!/usr/bin/env node
// HITO 96: verificación completa en un solo comando (Linux/macOS/CI).
//
// PROGRESS.md muestra que cada sesión re-verificaba 7 comandos a mano; en el
// HITO 95 eso terminó en trabajo duplicado (se rehizo el HITO 1 antes de mirar
// el remoto). Este runner corre toda la matriz en orden, se detiene en el primer
// fallo y deja un resumen. CI (build.yml) hace lo mismo; esto es para sesiones
// locales / OpenHands sin depender de la nube.
//
// Uso:
//   node scripts/verify-all.mjs             # corre todo lo disponible
//   node scripts/verify-all.mjs --no-pg     # saltea el paso que exige PostgreSQL real
//
// Los pasos LWW/prune/sync:pg usan Postgres embebido (PGlite) y no necesitan un
// servidor. Sólo `test:rls:pg` levanta un clúster real, así que se saltea con
// una razón explícita cuando no hay `initdb` en el sistema.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';

// Orden de menor a mayor costo: typecheck primero, luego lógica pura, luego los
// que levantan Postgres. `script` debe existir en package.json (lo verifica
// __tests__/verifyAll.test.ts para que la lista no derive).
export const STEPS = [
  // PASO 0: el chequeo de rama va primero. Es el fallo que más caro salió en
  // este repo (hitos reescritos sobre `main`, congelado en 9687a8e).
  { name: 'preflight', script: 'preflight' },
  { name: 'typecheck', script: 'typecheck' },
  { name: 'logic', script: 'test:logic' },
  { name: 'lww', script: 'test:lww' },
  { name: 'prune', script: 'test:prune' },
  // La suite RLS principal (PGlite, ~294 aserciones) no necesita servidor, así
  // que va acá y no puede saltearse: es la guarda de aislamiento entre
  // inquilinos y era la única que quedaba fuera de la matriz.
  { name: 'rls', script: 'test:rls' },
  { name: 'sync:pg', script: 'test:sync:pg' },
  { name: 'sync:wm', script: 'test:sync:wm' },
  { name: 'rls:pg', script: 'test:rls:pg', needsPostgres: true },
];

/** ¿Hay un `initdb` utilizable? (PATH o el layout de Debian/Ubuntu). */
export function hasPostgres() {
  if (process.env.EVENTOPS_USE_EXTERNAL_PG === 'true') return true;
  const onPath = spawnSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' });
  if (onPath.status === 0 && onPath.stdout.trim()) return true;
  try {
    return readdirSync('/usr/lib/postgresql').some((v) =>
      existsSync(`/usr/lib/postgresql/${v}/bin/initdb`),
    );
  } catch {
    return false;
  }
}

/**
 * Resuelve qué pasos correr. Función pura para poder testear la decisión de
 * skip sin ejecutar nada. `skipPg` fuerza el salto aunque haya Postgres.
 * @returns {Array<{name: string, script: string, run: boolean, skipReason?: string}>}
 */
export function plan(steps, { pgAvailable, skipPg = false }) {
  return steps.map((step) => {
    if (!step.needsPostgres) return { ...step, run: true };
    if (skipPg) return { ...step, run: false, skipReason: 'omitido con --no-pg' };
    if (!pgAvailable) return { ...step, run: false, skipReason: 'sin PostgreSQL (falta initdb)' };
    return { ...step, run: true };
  });
}

function runStep(step) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return spawnSync(npm, ['run', '--silent', step.script], { stdio: 'inherit' }).status === 0;
}

function main() {
  const skipPg = process.argv.includes('--no-pg');
  const resolved = plan(STEPS, { pgAvailable: hasPostgres(), skipPg });

  // `--plan` imprime la matriz resuelta y no ejecuta nada: lo usa
  // __tests__/verifyAll.test.ts para verificar la lista sin correr 8 pasos.
  if (process.argv.includes('--plan')) {
    console.log(JSON.stringify(resolved.map(({ name, script, run, skipReason }) => ({ name, script, run, skipReason: skipReason ?? null }))));
    return;
  }

  const results = [];

  for (const step of resolved) {
    if (!step.run) {
      console.log(`\n[verify:all] SKIP ${step.name} — ${step.skipReason}`);
      results.push({ name: step.name, status: 'skip', reason: step.skipReason });
      continue;
    }
    console.log(`\n[verify:all] ▶ ${step.name} (npm run ${step.script})`);
    const ok = runStep(step);
    results.push({ name: step.name, status: ok ? 'pass' : 'fail' });
    if (!ok) {
      console.error(`[verify:all] ✖ ${step.name} FALLÓ — se detiene la matriz`);
      break;
    }
  }

  const failed = results.some((r) => r.status === 'fail');
  console.log('\n[verify:all] resumen');
  for (const r of results) {
    const mark = r.status === 'pass' ? 'ok  ' : r.status === 'skip' ? 'skip' : 'FAIL';
    console.log(`  ${mark}  ${r.name}${r.reason ? ` (${r.reason})` : ''}`);
  }
  process.exit(failed ? 1 : 0);
}

// Sólo ejecuta cuando se lo invoca directamente (no al importarlo desde un test).
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
