// HITO 66: config plugin de Universal/App Links.
//
// El host del enlace de invitación no se puede escribir en `app.json`: depende
// de `EXPO_PUBLIC_INVITE_BASE_URL` (cada organización tiene el suyo). Este
// plugin lo traduce a las dos declaraciones que el sistema operativo exige para
// entregar un https a la app:
//
// - iOS: `ios.associatedDomains = ["applinks:<host>"]` (entitlement).
// - Android: intent-filter `autoVerify` con scheme/host/pathPrefix.
//
// Sin base configurada no se agrega nada: un host inventado produciría un
// entitlement que nunca verifica. Con una base inválida el build **falla**; es
// preferible a publicar un binario que no abre los enlaces.
//
// La lógica de parseo está duplicada respecto de `src/live/appLinks.ts` (el
// plugin se carga como JS plano, sin transpilar TS). `appLinksConfig.test.ts`
// compara ambas implementaciones sobre la misma tabla de casos.

const DEFAULT_BUNDLE_ID = 'com.eventops.app';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

function parseInviteBase(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { ok: false, code: 'missing' };

  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, code: 'unsafe' };
  }

  if (url.protocol !== 'https:') return { ok: false, code: 'unsafe' };
  if (url.port) return { ok: false, code: 'unsafe' };
  if (url.username || url.password) return { ok: false, code: 'unsafe' };
  if (url.search || url.hash) return { ok: false, code: 'unsafe' };

  const host = url.hostname.toLowerCase();
  if (!HOST_RE.test(host) || LOCAL_HOSTS.has(host)) return { ok: false, code: 'unsafe' };

  const pathPrefix = url.pathname.replace(/\/+$/, '');
  if (/[*?#]/.test(pathPrefix)) return { ok: false, code: 'unsafe' };

  return { ok: true, host, pathPrefix };
}

function hasDomain(domains, entry) {
  return domains.some((d) => String(d).toLowerCase() === entry.toLowerCase());
}

function hasFilter(filters, host, pathPrefix) {
  return filters.some(
    (f) =>
      Array.isArray(f && f.data) &&
      f.data.some(
        (d) =>
          String((d && d.scheme) || '').toLowerCase() === 'https' &&
          String((d && d.host) || '').toLowerCase() === host &&
          ((d && d.pathPrefix) || '/') === pathPrefix,
      ),
  );
}

/**
 * Aplica las declaraciones a partir de la base ya recibida (sin leer el
 * entorno). Separado del wrapper para poder probarlo: `babel-preset-expo`
 * sustituye `process.env.EXPO_PUBLIC_*` en build time, así que mutar
 * `process.env` dentro de un test no cambia lo que lee el plugin.
 */
function applyAppLinks(config, rawBase) {
  const value = typeof rawBase === 'string' ? rawBase.trim() : '';
  if (!value) return config;

  const parsed = parseInviteBase(value);
  if (!parsed.ok) {
    throw new Error(
      `[withInviteAppLinks] EXPO_PUBLIC_INVITE_BASE_URL debe ser una base https sin puerto, query ni hash (${parsed.code}): ${value}`,
    );
  }

  const host = parsed.host;
  const pathPrefix = parsed.pathPrefix;
  const domain = `applinks:${host}`;
  const domains = [...((config.ios && config.ios.associatedDomains) || [])];
  if (!hasDomain(domains, domain)) domains.push(domain);

  const prefix = pathPrefix || '/';
  const filters = [...((config.android && config.android.intentFilters) || [])];
  if (!hasFilter(filters, host, prefix)) {
    filters.push({
      action: 'VIEW',
      autoVerify: true,
      data: [{ scheme: 'https', host, pathPrefix: prefix }],
      category: ['BROWSABLE', 'DEFAULT'],
    });
  }

  return {
    ...config,
    ios: {
      ...(config.ios || {}),
      bundleIdentifier: (config.ios && config.ios.bundleIdentifier) || DEFAULT_BUNDLE_ID,
      associatedDomains: domains,
    },
    android: { ...(config.android || {}), intentFilters: filters },
  };
}

function withInviteAppLinks(config) {
  return applyAppLinks(config, process.env.EXPO_PUBLIC_INVITE_BASE_URL);
}

module.exports = withInviteAppLinks;
module.exports.applyAppLinks = applyAppLinks;
module.exports.parseInviteBase = parseInviteBase;
module.exports.DEFAULT_BUNDLE_ID = DEFAULT_BUNDLE_ID;
