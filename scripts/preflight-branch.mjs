#!/usr/bin/env node
// Preflight de rama: evita el error que ya ocurrió dos veces (HITO 1 duplicado
// dos veces porque la sesión arrancó desde `main`, que está congelado en 9687a8e,
// mientras todo el trabajo vive en `openhands/eventops-sync-hardening`).
//
// Uso:
//   node scripts/preflight-branch.mjs            # chequeo real (git + ls-remote)
//   node scripts/preflight-branch.mjs --self-test # prueba la tabla de decisión
//
// Exit: 0 = seguro para trabajar | 1 = riesgo de duplicar trabajo ajeno
//       (sin git, sin red o rama remota inexistente => 0 con aviso)

import { execFileSync } from 'node:child_process';

export const WORK_BRANCH = 'openhands/eventops-sync-hardening';

/**
 * Decide si el clon actual es una base válida para empezar a trabajar.
 * Función pura: toda la información de git entra por parámetro.
 * @param {{branch: string|null, localHead: string|null, remoteHead: string|null,
 *          remoteIsAncestorOfLocal: boolean|null, networkOk: boolean}} input
 * @returns {{ok: boolean, level: 'ok'|'skip'|'block', message: string}}
 */
export function decide(input) {
  const { branch, localHead, remoteHead, remoteIsAncestorOfLocal, networkOk } = input;

  if (!localHead || !branch) {
    return { ok: true, level: 'skip', message: 'no es un repo git con HEAD: preflight omitido' };
  }
  if (branch === 'main' || branch === 'master') {
    return {
      ok: false,
      level: 'block',
      message:
        `estás en "${branch}" (estado congelado). El trabajo real vive en "${WORK_BRANCH}"; ` +
        `trabajar acá duplica hitos ya entregados. Corré: git fetch origin ${WORK_BRANCH} && ` +
        `git checkout -B ${WORK_BRANCH} FETCH_HEAD (guardando antes tu trabajo local en otra rama).`,
    };
  }
  if (!networkOk) {
    return { ok: true, level: 'skip', message: 'sin acceso a origin: no se puede comparar con el remoto' };
  }
  if (!remoteHead) {
    return { ok: true, level: 'skip', message: `"${WORK_BRANCH}" no existe en origin todavía` };
  }
  if (localHead === remoteHead) {
    return { ok: true, level: 'ok', message: `HEAD coincide con origin/${WORK_BRANCH} (${localHead.slice(0, 7)})` };
  }
  if (remoteIsAncestorOfLocal) {
    return { ok: true, level: 'ok', message: `HEAD está adelante de origin/${WORK_BRANCH}: base válida` };
  }
  return {
    ok: false,
    level: 'block',
    message:
      `HEAD (${localHead.slice(0, 7)}) no contiene a origin/${WORK_BRANCH} (${remoteHead.slice(0, 7)}): ` +
      'el clon está atrás o divergió. Hacé fetch y recreá la rama en el tip real antes de escribir código.',
  };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function inspect() {
  let branch = null;
  let localHead = null;
  try {
    branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    localHead = git(['rev-parse', 'HEAD']);
    if (branch === 'HEAD') branch = null; // detached
  } catch {
    return { branch: null, localHead: null, remoteHead: null, remoteIsAncestorOfLocal: null, networkOk: false };
  }

  let remoteHead = null;
  let networkOk = true;
  try {
    const out = git(['ls-remote', '--heads', 'origin', WORK_BRANCH]);
    remoteHead = out ? out.split(/\s+/)[0] : null;
  } catch {
    networkOk = false;
  }

  let remoteIsAncestorOfLocal = null;
  if (remoteHead) {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', remoteHead, localHead], { stdio: 'ignore' });
      remoteIsAncestorOfLocal = true;
    } catch {
      remoteIsAncestorOfLocal = false;
    }
  }

  return { branch, localHead, remoteHead, remoteIsAncestorOfLocal, networkOk };
}

const FIXTURES = [
  [{ branch: 'main', localHead: 'a'.repeat(40), remoteHead: 'b'.repeat(40), remoteIsAncestorOfLocal: false, networkOk: true }, false, 'main bloquea'],
  [{ branch: 'master', localHead: 'a'.repeat(40), remoteHead: null, remoteIsAncestorOfLocal: null, networkOk: true }, false, 'master bloquea'],
  [{ branch: 'openhands/eventops-sync-hardening', localHead: 'a'.repeat(40), remoteHead: 'a'.repeat(40), remoteIsAncestorOfLocal: true, networkOk: true }, true, 'igual al remoto'],
  [{ branch: 'openhands/eventops-sync-hardening', localHead: 'b'.repeat(40), remoteHead: 'a'.repeat(40), remoteIsAncestorOfLocal: true, networkOk: true }, true, 'adelante del remoto'],
  [{ branch: 'openhands/eventops-sync-hardening', localHead: 'a'.repeat(40), remoteHead: 'b'.repeat(40), remoteIsAncestorOfLocal: false, networkOk: true }, false, 'atrás del remoto'],
  [{ branch: 'openhands/eventops-sync-hardening', localHead: 'a'.repeat(40), remoteHead: 'b'.repeat(40), remoteIsAncestorOfLocal: false, networkOk: false }, true, 'sin red no bloquea'],
  [{ branch: 'openhands/eventops-sync-hardening', localHead: 'a'.repeat(40), remoteHead: null, remoteIsAncestorOfLocal: null, networkOk: true }, true, 'rama remota inexistente'],
  [{ branch: null, localHead: null, remoteHead: null, remoteIsAncestorOfLocal: null, networkOk: false }, true, 'sin repo git'],
  [{ branch: 'feature/x', localHead: 'b'.repeat(40), remoteHead: 'a'.repeat(40), remoteIsAncestorOfLocal: true, networkOk: true }, true, 'rama propia basada en el tip real'],
];

if (process.argv.includes('--self-test')) {
  let failed = 0;
  FIXTURES.forEach(([input, expected, name], i) => {
    const { ok } = decide(input);
    const pass = ok === expected;
    if (!pass) failed += 1;
    console.log(`${pass ? 'ok' : 'not ok'} ${i + 1} - ${name}`);
  });
  console.log(failed === 0 ? `\npreflight self-test: ${FIXTURES.length} passed, 0 failed` : `\npreflight self-test: ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

const result = decide(inspect());
console.log(`[preflight] ${result.level.toUpperCase()}: ${result.message}`);
process.exit(result.ok ? 0 : 1);
