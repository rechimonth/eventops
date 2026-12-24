#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const root = path.resolve(__dirname, '..');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
}

function validate({ app, eas, env = {}, requireLive = false }) {
  const errors = [];
  const expo = app?.expo;
  const staging = eas?.build?.staging;

  if (!expo?.name || !expo?.slug) errors.push('app.json must define expo.name and expo.slug.');
  if (!/^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/i.test(expo?.android?.package || '')) {
    errors.push('expo.android.package must be a valid reverse-domain Android identifier.');
  }

  if (!staging) {
    errors.push('Missing build.staging profile in eas.json.');
  } else {
    if (staging.distribution !== 'internal') errors.push('The staging profile must use distribution=internal.');
    if (staging.android?.buildType !== 'apk') errors.push('The staging profile must produce an installable APK.');
    if (staging.environment !== 'preview') errors.push('The staging profile must use the EAS preview environment.');
    if (staging.env?.EXPO_PUBLIC_USE_MOCKS !== 'false') {
      errors.push('The staging profile must compile with EXPO_PUBLIC_USE_MOCKS=false.');
    }
  }

  const staticProjectId = expo?.extra?.eas?.projectId || '';
  const projectId = (env.EAS_PROJECT_ID || staticProjectId).trim();
  if (projectId && !UUID_PATTERN.test(projectId)) errors.push('EAS_PROJECT_ID is not a valid UUID.');
  if (requireLive && !env.EAS_PROJECT_ID?.trim()) {
    errors.push('Missing EAS_PROJECT_ID in GitHub Actions Variables.');
  }

  if (requireLive) {
    const rawUrl = env.EXPO_PUBLIC_SUPABASE_URL?.trim();
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl || '');
    } catch {
      errors.push('Missing EXPO_PUBLIC_SUPABASE_URL or invalid URL.');
    }
    if (parsedUrl && (parsedUrl.protocol !== 'https:' || /xyzcompany|example\.com|localhost|127\.0\.0\.1/i.test(parsedUrl.hostname))) {
      errors.push('EXPO_PUBLIC_SUPABASE_URL must be a real HTTPS Supabase staging URL.');
    }

    const expectedProjectRef = env.EXPECTED_SUPABASE_STAGING_PROJECT_REF?.trim();
    if (!expectedProjectRef) {
      errors.push('Missing EXPECTED_SUPABASE_STAGING_PROJECT_REF; refusing to validate an unbound Supabase URL.');
    } else if (parsedUrl && parsedUrl.hostname.toLowerCase() !== (expectedProjectRef + '.supabase.co').toLowerCase()) {
      errors.push('EXPO_PUBLIC_SUPABASE_URL does not match the configured Supabase staging project ref.');
    }

    const anonKey = env.EXPO_PUBLIC_SUPABASE_ANON_KEY?.trim();
    if (!anonKey || anonKey.length < 20 || /\.\.\.|placeholder|replace.?me/i.test(anonKey)) {
      errors.push('Missing a real EXPO_PUBLIC_SUPABASE_ANON_KEY in the EAS preview environment.');
    }
    if (env.EXPO_PUBLIC_USE_MOCKS !== 'false') {
      errors.push('The EAS preview environment must set EXPO_PUBLIC_USE_MOCKS=false.');
    }
    if (env.EXPO_PUBLIC_SUPABASE_SERVICE_ROLE_KEY || env.EXPO_PUBLIC_SUPABASE_SECRET_KEY) {
      errors.push('A privileged key was found with an EXPO_PUBLIC_ prefix. Never expose service-role/secret keys to the client.');
    }
  }

  try {
    const appConfigFactory = require(path.join(root, 'app.config.js'));
    const resolved = appConfigFactory({ config: expo });
    const resolvedId = resolved?.extra?.eas?.projectId || '';
    if (projectId && resolvedId !== projectId) {
      errors.push('app.config.js is not resolving the expected EAS projectId.');
    }
    if (requireLive && resolvedId !== env.EAS_PROJECT_ID) {
      errors.push('The resolved app config does not match the EAS_PROJECT_ID from GitHub Actions.');
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  return { ok: errors.length === 0, errors };
}

function selfTest() {
  const app = {
    expo: {
      name: 'EventOps',
      slug: 'eventops',
      android: { package: 'com.eventops.app' },
      extra: {},
    },
  };
  const eas = {
    build: {
      staging: {
        distribution: 'internal',
        android: { buildType: 'apk' },
        environment: 'preview',
        env: { EXPO_PUBLIC_USE_MOCKS: 'false' },
      },
    },
  };
  const validEnv = {
    EAS_PROJECT_ID: '123e4567-e89b-42d3-a456-426614174000',
    EXPECTED_SUPABASE_STAGING_PROJECT_REF: 'eventops-staging',
    EXPO_PUBLIC_SUPABASE_URL: 'https://eventops-staging.supabase.co',
    EXPO_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_staging_key_for_tests_only',
    EXPO_PUBLIC_USE_MOCKS: 'false',
  };

  const cases = [
    ['static staging configuration is valid', { app, eas, env: {}, requireLive: false }, true],
    ['live staging configuration is valid', { app, eas, env: validEnv, requireLive: true }, true],
    ['rejects a missing EAS project ID', { app, eas, env: { ...validEnv, EAS_PROJECT_ID: '' }, requireLive: true }, false],
    ['rejects enabled mocks', { app, eas, env: { ...validEnv, EXPO_PUBLIC_USE_MOCKS: 'true' }, requireLive: true }, false],
    ['rejects a Supabase placeholder URL', { app, eas, env: { ...validEnv, EXPO_PUBLIC_SUPABASE_URL: 'https://xyzcompany.supabase.co' }, requireLive: true }, false],
    ['rejects a Supabase URL for the wrong project', { app, eas, env: { ...validEnv, EXPO_PUBLIC_SUPABASE_URL: 'https://production-project.supabase.co' }, requireLive: true }, false],
    ['rejects a public privileged key', { app, eas, env: { ...validEnv, EXPO_PUBLIC_SUPABASE_SERVICE_ROLE_KEY: 'never' }, requireLive: true }, false],
    ['rejects a demo staging profile', {
      app,
      eas: { build: { staging: { ...eas.build.staging, env: { EXPO_PUBLIC_USE_MOCKS: 'true' } } } },
      env: {},
      requireLive: false,
    }, false],
  ];

  const originalProjectId = process.env.EAS_PROJECT_ID;
  let failed = 0;
  try {
    for (const [name, input, expected] of cases) {
      process.env.EAS_PROJECT_ID = input.env.EAS_PROJECT_ID || '';
      const actual = validate(input).ok;
      const passed = actual === expected;
      if (!passed) failed += 1;
      console.log((passed ? 'ok' : 'not ok') + ' - ' + name);
    }
  } finally {
    if (originalProjectId === undefined) delete process.env.EAS_PROJECT_ID;
    else process.env.EAS_PROJECT_ID = originalProjectId;
  }

  console.log('\nstaging preflight self-test: ' + (cases.length - failed) + ' passed, ' + failed + ' failed');
  return failed === 0;
}

if (process.argv.includes('--self-test')) {
  process.exit(selfTest() ? 0 : 1);
}

const requireLive = process.argv.includes('--require-live');
let app;
let eas;
try {
  app = readJson('app.json');
  eas = readJson('eas.json');
} catch (error) {
  console.error('[staging preflight] Could not read app.json/eas.json: ' + error.message);
  process.exit(1);
}

const result = validate({ app, eas, env: process.env, requireLive });
if (!result.ok) {
  for (const error of result.errors) console.error('[staging preflight] ERROR: ' + error);
  process.exit(1);
}

console.log(requireLive
  ? '[staging preflight] OK: EAS project, internal APK and Supabase preview are ready; mocks disabled.'
  : '[staging preflight] OK: static staging configuration is valid. Remote credentials are not checked.');
