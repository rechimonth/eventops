import { createApp } from './app';

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_ANON_KEY,
  GROQ_API_KEY,
  GROQ_MODEL,
  LANDING_ORIGIN,
  PORT,
  TRUST_PROXY_HOPS,
  RATE_LIMIT_HASH_SECRET,
  MERCADOPAGO_WEBHOOK_SECRET,
  MERCADOPAGO_ACCESS_TOKEN,
} = process.env;

function bootError(code: string): never {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: 'fatal',
    event: 'server.boot_failed',
    code,
  }));
  process.exit(1);
}

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  bootError('missing_supabase_configuration');
}

let parsedSupabaseUrl: URL;
try {
  parsedSupabaseUrl = new URL(SUPABASE_URL);
} catch {
  bootError('invalid_supabase_url');
}

if (!['https:', 'http:'].includes(parsedSupabaseUrl.protocol)) {
  bootError('unsupported_supabase_protocol');
}
if (process.env.NODE_ENV === 'production' && parsedSupabaseUrl.protocol !== 'https:') {
  bootError('production_requires_https_supabase');
}
if (SUPABASE_SERVICE_ROLE_KEY === SUPABASE_ANON_KEY) {
  bootError('supabase_service_and_anon_keys_must_differ');
}

if (RATE_LIMIT_HASH_SECRET && Buffer.byteLength(RATE_LIMIT_HASH_SECRET, 'utf8') < 32) {
  bootError('rate_limit_hash_secret_too_short');
}

const port = PORT === undefined || PORT === '' ? 8787 : Number(PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  bootError('invalid_port');
}

const trustProxyHops = TRUST_PROXY_HOPS === undefined || TRUST_PROXY_HOPS === ''
  ? 0
  : Number(TRUST_PROXY_HOPS);
if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 10) {
  bootError('invalid_trust_proxy_hops');
}

const app = createApp({
  supabaseUrl: SUPABASE_URL,
  supabaseAnonKey: SUPABASE_ANON_KEY,
  supabaseServiceKey: SUPABASE_SERVICE_ROLE_KEY,
  groqApiKey: GROQ_API_KEY,
  groqModel: GROQ_MODEL,
  landingOrigin: LANDING_ORIGIN,
  rateLimitSecret: RATE_LIMIT_HASH_SECRET || SUPABASE_SERVICE_ROLE_KEY,
  trustProxyHops,
  mercadoPagoWebhookSecret: MERCADOPAGO_WEBHOOK_SECRET,
  mercadoPagoAccessToken: MERCADOPAGO_ACCESS_TOKEN,
});

const server = app.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: 'info',
    event: 'server.started',
    port,
    nodeEnv: process.env.NODE_ENV || 'development',
    trustProxyHops,
  }));
});

server.keepAliveTimeout = 5000;
server.headersTimeout = 10000;
server.requestTimeout = 20000;
server.maxRequestsPerSocket = 1000;

let shuttingDown = false;

function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: 'info',
    event: 'server.shutdown_started',
    signal,
  }));

  const forceTimer = setTimeout(() => {
    server.closeAllConnections();
    process.exit(1);
  }, 10000);
  forceTimer.unref();

  server.close((error) => {
    clearTimeout(forceTimer);
    if (error) {
      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'error',
        event: 'server.shutdown_failed',
      }));
      process.exit(1);
    }
    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'server.stopped',
    }));
    process.exit(0);
  });
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: 'fatal',
    event: 'server.listen_failed',
    code: error.code || 'unknown',
  }));
  process.exit(1);
});
