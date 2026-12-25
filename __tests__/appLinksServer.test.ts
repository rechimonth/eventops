// HITO 66: los archivos `.well-known` que hacen verificable un Universal/App
// Link. Se sirven desde el backend real (express) y fallan cerrado: sin la
// identidad del binario no se publica nada, porque un AASA con datos de relleno
// hace que el sistema operativo rechace el dominio.
//
// Además de la forma del documento importa que estas rutas no arrastren
// autenticación ni rate-limit: las piden los verificadores de Apple y Google,
// que no tienen JWT ni cupo.

import http from 'http';
import { AddressInfo } from 'net';
import { createApp, type AppDeps } from '../functions/app';
import {
  applePathForBase,
  appLinkAssetsFromEnv,
  buildAppleAppSiteAssociation,
  buildAssetLinks,
  normalizeFingerprint,
  type AppLinkAssets,
} from '../functions/appLinks';

const TEAM_ID = 'AB12CD34EF';
const FINGERPRINT = Array(32).fill('A1').join(':');

const ASSETS: AppLinkAssets = {
  appleAppId: `${TEAM_ID}.com.eventops.app`,
  applePaths: ['/invitado/*'],
  androidPackage: 'com.eventops.app',
  androidFingerprints: [FINGERPRINT],
};

interface Harness {
  port: number;
  rateLimitCalls: () => number;
  serviceCreations: () => number;
}

async function withServer(appLinks: AppLinkAssets | undefined, fn: (h: Harness) => Promise<void>) {
  let rateLimitCalls = 0;
  let serviceCreations = 0;
  const deps: AppDeps = {
    supabaseUrl: 'http://localhost',
    supabaseAnonKey: 'anon',
    supabaseServiceKey: 'service',
    appLinks,
    consumeRateLimit: async () => {
      rateLimitCalls += 1;
      return { allowed: true, remaining: 9, resetAt: new Date(Date.now() + 60_000).toISOString() };
    },
    createServiceClient: () => {
      serviceCreations += 1;
      throw new Error('los .well-known no deben tocar Supabase');
    },
  };
  const server = createApp(deps).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn({ port, rateLimitCalls: () => rateLimitCalls, serviceCreations: () => serviceCreations });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function get(port: number, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('sin identidad del binario', () => {
  test.each([
    '/.well-known/apple-app-site-association',
    '/.well-known/assetlinks.json',
  ])('%s responde 404 y no filtra nada', async (path) => {
    await withServer(undefined, async ({ port }) => {
      const res = await get(port, path);
      expect(res.status).toBe(404);
      expect(res.body).toBe('');
    });
  });

  test('unos datos incompletos tampoco publican: 404', async () => {
    const broken: AppLinkAssets = { ...ASSETS, androidFingerprints: ['no-es-una-huella'] };
    await withServer(broken, async ({ port }) => {
      expect((await get(port, '/.well-known/assetlinks.json')).status).toBe(404);
    });
  });
});

describe('con identidad válida', () => {
  test('publica el apple-app-site-association como JSON sin redirect', async () => {
    await withServer(ASSETS, async ({ port }) => {
      const res = await get(port, '/.well-known/apple-app-site-association');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.headers['cache-control']).toContain('max-age');
      expect(res.headers.location).toBeUndefined();
      expect(JSON.parse(res.body)).toEqual({
        applinks: {
          apps: [],
          details: [{ appIDs: [`${TEAM_ID}.com.eventops.app`], components: [{ '/': '/invitado/*' }] }],
        },
      });
    });
  });

  test('publica assetlinks.json con la huella del certificado', async () => {
    await withServer(ASSETS, async ({ port }) => {
      const res = await get(port, '/.well-known/assetlinks.json');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(JSON.parse(res.body)).toEqual([
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.eventops.app',
            sha256_cert_fingerprints: [FINGERPRINT],
          },
        },
      ]);
    });
  });

  test('no exige JWT ni consume rate-limit ni toca Supabase', async () => {
    await withServer(ASSETS, async ({ port, rateLimitCalls, serviceCreations }) => {
      const aasa = await get(port, '/.well-known/apple-app-site-association');
      const links = await get(port, '/.well-known/assetlinks.json');
      expect(aasa.status).toBe(200);
      expect(links.status).toBe(200);
      expect(rateLimitCalls()).toBe(0);
      expect(serviceCreations()).toBe(0);
    });
  });
});

describe('appLinkAssetsFromEnv', () => {
  const env = {
    APPLE_TEAM_ID: TEAM_ID,
    ANDROID_CERT_SHA256: FINGERPRINT.toLowerCase(),
    INVITE_BASE_URL: 'https://mi-boda.eventops.app/invitado',
  };

  test('deriva la identidad completa del entorno', () => {
    expect(appLinkAssetsFromEnv(env)).toEqual({
      appleAppId: `${TEAM_ID}.com.eventops.app`,
      applePaths: ['/invitado/*'],
      androidPackage: 'com.eventops.app',
      androidFingerprints: [FINGERPRINT],
    });
  });

  test('normaliza un team id en minúsculas a su forma canónica', () => {
    expect(appLinkAssetsFromEnv({ ...env, APPLE_TEAM_ID: 'ab12cd34ef' })?.appleAppId).toBe(
      `${TEAM_ID}.com.eventops.app`,
    );
  });

  test('acepta una base raíz', () => {
    expect(appLinkAssetsFromEnv({ ...env, INVITE_BASE_URL: 'https://mi-boda.eventops.app' })?.applePaths).toEqual(['/*']);
  });

  test('normaliza mayúsculas, guiones y deduplica huellas', () => {
    const dashed = FINGERPRINT.replace(/:/g, '-').toLowerCase();
    expect(
      appLinkAssetsFromEnv({ ...env, ANDROID_CERT_SHA256: `${FINGERPRINT}, ${dashed}` })?.androidFingerprints,
    ).toEqual([FINGERPRINT]);
  });

  test.each([
    ['sin team id', { ...env, APPLE_TEAM_ID: undefined }],
    ['team id corto', { ...env, APPLE_TEAM_ID: 'ABC' }],
    ['team id con guión', { ...env, APPLE_TEAM_ID: 'AB12-CD34E' }],
    ['sin huella', { ...env, ANDROID_CERT_SHA256: undefined }],
    ['huella inválida', { ...env, ANDROID_CERT_SHA256: 'DE:AD:BE:EF' }],
    ['una huella buena y una mala', { ...env, ANDROID_CERT_SHA256: `${FINGERPRINT},nope` }],
    ['sin base de invitación', { ...env, INVITE_BASE_URL: undefined }],
    ['base http', { ...env, INVITE_BASE_URL: 'http://mi-boda.eventops.app/invitado' }],
    ['base con query', { ...env, INVITE_BASE_URL: 'https://mi-boda.eventops.app/invitado?x=1' }],
    ['package inválido', { ...env, ANDROID_PACKAGE: 'sin-puntos' }],
    ['bundle inválido', { ...env, APPLE_BUNDLE_ID: 'sin puntos' }],
  ])('falla cerrado (%s)', (_label, value) => {
    expect(appLinkAssetsFromEnv(value)).toBeNull();
  });

  test('la huella debe ser SHA-256 completa', () => {
    expect(normalizeFingerprint(FINGERPRINT)).toBe(FINGERPRINT);
    expect(normalizeFingerprint(FINGERPRINT.slice(0, -2))).toBeNull();
    expect(normalizeFingerprint('')).toBeNull();
    expect(normalizeFingerprint(null)).toBeNull();
  });

  test('el patrón de ruta sale de la base, nunca de la query', () => {
    expect(applePathForBase('https://mi-boda.eventops.app/invitado/')).toBe('/invitado/*');
    expect(applePathForBase('https://mi-boda.eventops.app/invitado?x=1')).toBeNull();
    expect(applePathForBase('http://localhost:3000/invitado')).toBeNull();
  });
});

describe('builders', () => {
  test('el AASA rechaza un appID sin Team ID válido', () => {
    expect(buildAppleAppSiteAssociation({ ...ASSETS, appleAppId: 'com.eventops.app' })).toBeNull();
  });

  test('el AASA rechaza patrones que no empiezan en / o no terminan en *', () => {
    expect(buildAppleAppSiteAssociation({ ...ASSETS, applePaths: ['invitado/*'] })).toBeNull();
    expect(buildAppleAppSiteAssociation({ ...ASSETS, applePaths: ['/invitado'] })).toBeNull();
    expect(buildAppleAppSiteAssociation({ ...ASSETS, applePaths: [] })).toBeNull();
  });

  test('assetlinks rechaza un package sin dominio y huellas vacías', () => {
    expect(buildAssetLinks({ ...ASSETS, androidPackage: 'eventops' })).toBeNull();
    expect(buildAssetLinks({ ...ASSETS, androidFingerprints: [] })).toBeNull();
  });
});
