// HITO 66: archivos `.well-known` de Universal/App Links.
//
// Para que un https abra la app, el host del enlace de invitación debe publicar:
//   - iOS:     /.well-known/apple-app-site-association  (JSON, sin extensión)
//   - Android: /.well-known/assetlinks.json
// Ambos se derivan de la identidad real del binario (Team ID de Apple, package
// de Android y huella SHA-256 del certificado de firma). Ese material no vive en
// el repositorio, así que se inyecta por entorno.
//
// Política: **falla cerrado**. Si falta cualquier dato, o un valor no tiene el
// formato esperado, el documento es `null` y el endpoint responde 404. Un AASA
// con un Team ID de relleno o una huella inventada no "casi funciona": hace que
// el sistema operativo rechace el dominio y el enlace siga abriendo el navegador.

export interface AppLinkEnv {
  APPLE_TEAM_ID?: string;
  APPLE_BUNDLE_ID?: string;
  ANDROID_PACKAGE?: string;
  ANDROID_CERT_SHA256?: string;
  INVITE_BASE_URL?: string;
}

export interface AppLinkAssets {
  /** `<TEAM_ID>.<bundle id>`, el identificador que espera Apple. */
  appleAppId: string;
  /** Patrones de ruta que la app reclama, p. ej. `/invitado/*`. */
  applePaths: string[];
  androidPackage: string;
  /** Huellas SHA-256 en mayúsculas, con dos puntos. */
  androidFingerprints: string[];
}

const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const FINGERPRINT_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

const DEFAULT_BUNDLE_ID = 'com.eventops.app';
const DEFAULT_ANDROID_PACKAGE = 'com.eventops.app';

/** Normaliza a mayúsculas con dos puntos; `null` si no es una huella SHA-256. */
export function normalizeFingerprint(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/-/g, ':').toUpperCase();
  return FINGERPRINT_RE.test(value) ? value : null;
}

/**
 * Patrón de ruta que reclama la app a partir de la base del enlace.
 * `https://mi-boda.app/invitado` → `/invitado/*`; base raíz → `/*`.
 */
export function applePathForBase(rawBase: unknown): string | null {
  const value = typeof rawBase === 'string' ? rawBase.trim() : '';
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.search || url.hash) return null;
  const path = url.pathname.replace(/\/+$/, '');
  if (/[*?#]/.test(path)) return null;
  if (/(^|\/)\.\.?(\/|$)/.test(path)) return null;
  return `${path}/*`;
}

/** Construye los datos del binario desde el entorno. `null` si falta algo. */
export function appLinkAssetsFromEnv(env: AppLinkEnv): AppLinkAssets | null {
  const teamId = (env.APPLE_TEAM_ID ?? '').trim().toUpperCase();
  if (!TEAM_ID_RE.test(teamId)) return null;

  const bundleId = (env.APPLE_BUNDLE_ID ?? '').trim() || DEFAULT_BUNDLE_ID;
  if (!PACKAGE_RE.test(bundleId)) return null;

  const androidPackage = (env.ANDROID_PACKAGE ?? '').trim() || DEFAULT_ANDROID_PACKAGE;
  if (!PACKAGE_RE.test(androidPackage)) return null;

  const fingerprints = (env.ANDROID_CERT_SHA256 ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map(normalizeFingerprint);
  if (fingerprints.length === 0 || fingerprints.some((f) => !f)) return null;

  const path = applePathForBase(env.INVITE_BASE_URL);
  if (!path) return null;

  return {
    appleAppId: `${teamId}.${bundleId}`,
    applePaths: [path],
    androidPackage,
    // La huella repetida (misma firma en dos líneas) no aporta y confunde.
    androidFingerprints: Array.from(new Set(fingerprints as string[])),
  };
}

export interface AppleAppSiteAssociation {
  applinks: {
    apps: string[];
    details: { appIDs: string[]; components: { '/': string }[] }[];
  };
}

export function buildAppleAppSiteAssociation(assets: AppLinkAssets): AppleAppSiteAssociation | null {
  if (!TEAM_ID_RE.test(assets.appleAppId.split('.')[0] ?? '')) return null;
  if (assets.applePaths.length === 0) return null;
  if (assets.applePaths.some((p) => !p.startsWith('/') || !p.endsWith('*'))) return null;
  return {
    applinks: {
      apps: [],
      details: [{ appIDs: [assets.appleAppId], components: assets.applePaths.map((p) => ({ '/': p })) }],
    },
  };
}

export interface AssetLinkStatement {
  relation: string[];
  target: {
    namespace: 'android_app';
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
}

export function buildAssetLinks(assets: AppLinkAssets): AssetLinkStatement[] | null {
  if (!PACKAGE_RE.test(assets.androidPackage)) return null;
  if (assets.androidFingerprints.length === 0) return null;
  if (assets.androidFingerprints.some((f) => !FINGERPRINT_RE.test(f))) return null;
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: assets.androidPackage,
        sha256_cert_fingerprints: assets.androidFingerprints,
      },
    },
  ];
}
