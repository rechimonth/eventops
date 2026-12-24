import { createApp } from './app';

// Bootstrap del backend AI/ops: valida env, construye la app y escucha.
// La lógica de rutas vive en ./app (createApp) para poder probarla aislada.

const {
  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY,
  GROQ_API_KEY, GROQ_MODEL, LANDING_ORIGIN, PORT,
  RATE_LIMIT_SECRET, TRUST_PROXY_HOPS,
} = process.env;

for (const [k, v] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY })) {
  if (!v) {
    console.error(`[boot] falta ${k}: el servidor no arranca sin Supabase.`);
    process.exit(1);
  }
}

const parsedProxyHops = Number.parseInt(TRUST_PROXY_HOPS ?? '0', 10);

const app = createApp({
  supabaseUrl: SUPABASE_URL!,
  supabaseAnonKey: SUPABASE_ANON_KEY!,
  supabaseServiceKey: SUPABASE_SERVICE_ROLE_KEY!,
  groqApiKey: GROQ_API_KEY,
  groqModel: GROQ_MODEL,
  landingOrigin: LANDING_ORIGIN,
  rateLimitSecret: RATE_LIMIT_SECRET,
  trustProxyHops: Number.isFinite(parsedProxyHops) && parsedProxyHops > 0 ? parsedProxyHops : 0,
});

app.listen(Number(PORT ?? 8787), () => console.log('AI ops listo'));
