import { createApp } from './app';
import { appLinkAssetsFromEnv } from './appLinks';

// Bootstrap del backend AI/ops: valida env, construye la app y escucha.
// La lógica de rutas vive en ./app (createApp) para poder probarla aislada.

const {
  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY,
  GROQ_API_KEY, GROQ_MODEL, LANDING_ORIGIN, PORT,
  RATE_LIMIT_SECRET, TRUST_PROXY_HOPS,
  APPLE_TEAM_ID, APPLE_BUNDLE_ID, ANDROID_PACKAGE, ANDROID_CERT_SHA256, INVITE_BASE_URL,
  MERCADOPAGO_ACCESS_TOKEN, MERCADOPAGO_NOTIFICATION_URL, MERCADOPAGO_BACK_URL,
} = process.env;

for (const [k, v] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY })) {
  if (!v) {
    console.error(`[boot] falta ${k}: el servidor no arranca sin Supabase.`);
    process.exit(1);
  }
}

const parsedProxyHops = Number.parseInt(TRUST_PROXY_HOPS ?? '0', 10);

// HITO 66: si falta la identidad del binario, `appLinks` es undefined y los
// `.well-known` responden 404 (no se publica un documento con relleno).
const appLinks = appLinkAssetsFromEnv({
  APPLE_TEAM_ID, APPLE_BUNDLE_ID, ANDROID_PACKAGE, ANDROID_CERT_SHA256, INVITE_BASE_URL,
}) ?? undefined;
if (!appLinks) console.warn('[boot] app links deshabilitados: falta APPLE_TEAM_ID, ANDROID_CERT_SHA256 o INVITE_BASE_URL válidos.');

const app = createApp({
  supabaseUrl: SUPABASE_URL!,
  supabaseAnonKey: SUPABASE_ANON_KEY!,
  supabaseServiceKey: SUPABASE_SERVICE_ROLE_KEY!,
  groqApiKey: GROQ_API_KEY,
  groqModel: GROQ_MODEL,
  landingOrigin: LANDING_ORIGIN,
  rateLimitSecret: RATE_LIMIT_SECRET,
  trustProxyHops: Number.isFinite(parsedProxyHops) && parsedProxyHops > 0 ? parsedProxyHops : 0,
  appLinks,
  mercadopagoAccessToken: MERCADOPAGO_ACCESS_TOKEN,
  mercadopagoNotificationUrl: MERCADOPAGO_NOTIFICATION_URL,
  mercadopagoBackUrl: MERCADOPAGO_BACK_URL,
});

app.listen(Number(PORT ?? 8787), () => console.log('AI ops listo'));
