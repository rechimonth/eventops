import express, { Request, Response, NextFunction } from 'express';
import { createClient } from '@supabase/supabase-js';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export interface SupabaseLike {
  from(table: string): any;
  rpc(functionName: string, args?: Record<string, unknown>): any;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  resetAt: string;
}

export interface AppDeps {
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceKey: string;
  groqApiKey?: string;
  groqModel?: string;
  landingOrigin?: string;
  mercadoPagoWebhookSecret?: string;
  mercadoPagoAccessToken?: string;
  rateLimitSecret?: string;
  trustProxyHops?: number;
  /** Verifica el JWT y devuelve el usuario, o null si es inválido/expirado. */
  getUser?(token: string): Promise<{ id: string } | null>;
  /** Cliente anon atado al JWT del usuario: aplica RLS como ese usuario. */
  createUserClient?(token: string): SupabaseLike;
  /** Cliente service_role: solo para RPC/flows de backend. */
  createServiceClient?(): SupabaseLike;
  /** Rate limiter compartido, inyectable para pruebas deterministas. */
  consumeRateLimit?(keyHash: string, limit: number, windowSeconds: number): Promise<RateLimitDecision>;
  /** Logger estructurado; no recibe cabeceras, tokens, cuerpos ni direcciones IP. */
  logger?(entry: Record<string, unknown>): void;
  llm?(prompt: string, input: string): Promise<string>;
  fetchImpl?: typeof fetch;
}

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 15000;
const UPSTREAM_TIMEOUT_MS = 8000;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;

function verifyMercadoPagoSignature(
  header: string,
  requestId: string,
  resourceId: string,
  secret: string,
): boolean {
  const parts = new Map<string, string>();
  for (const part of header.split(',')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    parts.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  const timestamp = parts.get('ts');
  const suppliedHash = parts.get('v1');
  if (!timestamp || !/^\d+$/.test(timestamp) || !suppliedHash || !/^[a-f0-9]{64}$/i.test(suppliedHash)) {
    return false;
  }
  const manifest = `id:${resourceId};request-id:${requestId};ts:${timestamp};`;
  const expected = createHmac('sha256', secret).update(manifest).digest();
  const supplied = Buffer.from(suppliedHash, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function defaultGetUser(deps: AppDeps) {
  return async (token: string): Promise<{ id: string } | null> => {
    const anon = createClient(deps.supabaseUrl, deps.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await anon.auth.getUser(token);
    if (error || !data.user) return null;
    return { id: data.user.id };
  };
}

function defaultCreateUserClient(deps: AppDeps) {
  return (token: string): SupabaseLike =>
    createClient(deps.supabaseUrl, deps.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
}

function defaultCreateServiceClient(deps: AppDeps) {
  return (): SupabaseLike =>
    createClient(deps.supabaseUrl, deps.supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
}

function defaultLlm(deps: AppDeps) {
  const doFetch = deps.fetchImpl ?? fetch;
  return async (prompt: string, input: string): Promise<string> => {
    if (!deps.groqApiKey || !deps.groqModel) throw new Error('AI_NO_CONFIG');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const response = await doFetch(GROQ_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deps.groqApiKey}` },
        body: JSON.stringify({
          model: deps.groqModel,
          messages: [
            { role: 'system', content: prompt },
            { role: 'user', content: input },
          ],
          temperature: 0.6,
        }),
        signal: ctrl.signal,
      });
      if (!response.ok) throw new Error(`AI_UPSTREAM_${response.status}`);
      const json: any = await response.json();
      const output = json.choices?.[0]?.message?.content;
      if (!output) throw new Error('AI_EMPTY');
      return output;
    } finally {
      clearTimeout(timer);
    }
  };
}

function logSafely(logger: (entry: Record<string, unknown>) => void, entry: Record<string, unknown>) {
  try {
    logger({ timestamp: new Date().toISOString(), ...entry });
  } catch {
    // A logging sink must never take the API process down.
  }
}

function rateLimitRow(value: unknown): RateLimitDecision | null {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== 'object') return null;
  const candidate = row as Record<string, unknown>;
  if (typeof candidate.allowed !== 'boolean') return null;
  const remaining = Number(candidate.remaining);
  const resetAt = typeof candidate.reset_at === 'string'
    ? candidate.reset_at
    : typeof candidate.resetAt === 'string'
      ? candidate.resetAt
      : '';
  if (!Number.isInteger(remaining) || remaining < 0 || !resetAt || !Number.isFinite(Date.parse(resetAt))) {
    return null;
  }
  return { allowed: candidate.allowed, remaining, resetAt };
}

export function createApp(deps: AppDeps): express.Express {
  const getUser = deps.getUser ?? defaultGetUser(deps);
  const createUserClient = deps.createUserClient ?? defaultCreateUserClient(deps);
  const createServiceClient = deps.createServiceClient ?? defaultCreateServiceClient(deps);
  const llm = deps.llm ?? defaultLlm(deps);
  const doFetch = deps.fetchImpl ?? fetch;
  const logger = deps.logger ?? ((entry) => console.log(JSON.stringify(entry)));
  const limitSecret = deps.rateLimitSecret || deps.supabaseServiceKey;
  let cachedServiceClient: SupabaseLike | undefined;

  const serviceClient = (): SupabaseLike => {
    if (!cachedServiceClient) cachedServiceClient = createServiceClient();
    return cachedServiceClient;
  };

  const consumeRateLimit = deps.consumeRateLimit ?? (async (
    keyHash: string,
    limit: number,
    windowSeconds: number,
  ): Promise<RateLimitDecision> => {
    const { data, error } = await serviceClient().rpc('consume_api_rate_limit', {
      p_key_hash: keyHash,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    });
    if (error) throw new Error('RATE_LIMIT_STORAGE_FAILED');
    const decision = rateLimitRow(data);
    if (!decision) throw new Error('RATE_LIMIT_RESPONSE_INVALID');
    return decision;
  });

  const app = express();
  app.disable('x-powered-by');

  const proxyHops = deps.trustProxyHops ?? 0;
  app.set('trust proxy', Number.isInteger(proxyHops) && proxyHops > 0 ? proxyHops : false);

  // Request IDs and privacy-safe access logs. Query strings, payloads, IPs and
  // authorization headers are deliberately excluded from logs.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const supplied = req.header('x-request-id');
    const requestId = supplied && REQUEST_ID_PATTERN.test(supplied) ? supplied : randomUUID();
    const startedAt = Date.now();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.on('finish', () => {
      logSafely(logger, {
        level: 'info',
        event: 'http.request',
        requestId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    });
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        res.status(503).json({ error: 'timeout', requestId: res.locals.requestId });
      }
    }, REQUEST_TIMEOUT_MS);
    res.on('finish', () => clearTimeout(timer));
    res.on('close', () => clearTimeout(timer));
    next();
  });

  app.use(express.json({ limit: '10kb', strict: true }));

  // Explicit CORS allowlist for public event landing pages.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    const allowed = (deps.landingOrigin ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const originAllowed = typeof origin === 'string' && allowed.includes(origin);

    if (originAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, X-Request-Id, X-Signature',
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'X-Request-Id, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After',
      );
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      if (origin && !originAllowed) return void res.sendStatus(403);
      return void res.sendStatus(204);
    }
    next();
  });

  app.get('/health/live', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/health/ready', async (_req: Request, res: Response) => {
    try {
      const { data, error } = await serviceClient().rpc('backend_healthcheck');
      if (error || data !== true) {
        logSafely(logger, {
          level: 'error',
          event: 'health.readiness_failed',
          requestId: res.locals.requestId,
          dependency: 'supabase',
        });
        return void res.status(503).json({ status: 'not_ready', requestId: res.locals.requestId });
      }
      return void res.status(200).json({ status: 'ready' });
    } catch {
      logSafely(logger, {
        level: 'error',
        event: 'health.readiness_failed',
        requestId: res.locals.requestId,
        dependency: 'supabase',
      });
      return void res.status(503).json({ status: 'not_ready', requestId: res.locals.requestId });
    }
  });

  // Shared atomic limiter. A database outage fails closed (503), never silently
  // downgrades to per-process limits that are bypassable across replicas.
  function limiter(bucket: string, maxPerWindow: number, windowSeconds = 60) {
    return async (req: Request, res: Response, next: NextFunction) => {
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const keyHash = createHmac('sha256', limitSecret)
        .update(`v1:${bucket}:${clientIp}`)
        .digest('hex');
      try {
        const decision = await consumeRateLimit(keyHash, maxPerWindow, windowSeconds);
        const resetEpoch = Math.ceil(Date.parse(decision.resetAt) / 1000);
        const resetInSeconds = Math.max(0, resetEpoch - Math.floor(Date.now() / 1000));
        res.setHeader('RateLimit-Limit', String(maxPerWindow));
        res.setHeader('RateLimit-Remaining', String(decision.remaining));
        res.setHeader('RateLimit-Reset', String(resetInSeconds));
        if (!decision.allowed) {
          res.setHeader('Retry-After', String(Math.max(1, resetInSeconds)));
          return void res.status(429).json({
            error: 'rate_limited',
            requestId: res.locals.requestId,
          });
        }
        next();
      } catch {
        logSafely(logger, {
          level: 'error',
          event: 'rate_limit.unavailable',
          requestId: res.locals.requestId,
          bucket,
        });
        return void res.status(503).json({
          error: 'rate_limit_unavailable',
          requestId: res.locals.requestId,
        });
      }
    };
  }

  async function requireUser(req: Request, res: Response, next: NextFunction) {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return void res.status(401).json({ error: 'unauthorized', requestId: res.locals.requestId });
    try {
      const user = await getUser(token);
      if (!user) return void res.status(401).json({ error: 'unauthorized', requestId: res.locals.requestId });
      res.locals.userId = user.id;
      res.locals.token = token;
      next();
    } catch {
      logSafely(logger, {
        level: 'error',
        event: 'auth.provider_unavailable',
        requestId: res.locals.requestId,
      });
      return void res.status(503).json({ error: 'auth_unavailable', requestId: res.locals.requestId });
    }
  }

  app.post('/ai/boundary', limiter('ai', 10), requireUser, async (req: Request, res: Response) => {
    try {
      const out = await llm(
        'Eres un mediador diplomático de bodas. Devuelve 3 opciones cortas (firme, cálida, neutra) para poner límites sin conflicto.',
        String(req.body.input ?? '').slice(0, 2000),
      );
      res.json({ options: out });
    } catch {
      logSafely(logger, {
        level: 'error',
        event: 'ai.upstream_failed',
        requestId: res.locals.requestId,
        provider: 'groq',
      });
      res.status(502).json({ error: 'ai_unavailable', requestId: res.locals.requestId });
    }
  });

  app.post('/ai/scraper', limiter('ai', 10), requireUser, async (req: Request, res: Response) => {
    const uas = ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Mozilla/5.0 (Linux; Android 14)'];
    const ua = uas[Math.floor(Math.random() * uas.length)];
    const q = String(req.body.query ?? '').slice(0, 200);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const upstream = await doFetch(
        `https://api.duckduckgo.com/?q=${encodeURIComponent(q + ' precio casamiento')}&format=json`,
        { headers: { 'User-Agent': ua }, signal: controller.signal },
      );
      if (!upstream.ok) throw new Error('SCRAPER_UPSTREAM_FAILED');
      const json: any = await upstream.json();
      res.json({
        query: q,
        hint: String(json.AbstractText ?? '').slice(0, 200) || 'usar Casamientos.com.ar/Zankyou para detalle',
        provisional: true,
      });
    } catch {
      res.json({ query: q, hint: '', provisional: true });
    } finally {
      clearTimeout(timer);
    }
  });

  app.post('/ai/rsvp-chase', limiter('ai', 10), requireUser, async (req: Request, res: Response) => {
    const eventId = String(req.body.eventId ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(eventId)) {
      return void res.status(400).json({ error: 'eventId inválido', requestId: res.locals.requestId });
    }
    try {
      const userClient = createUserClient(res.locals.token);
      const { data: event, error: eventError } = await userClient
        .from('events')
        .select('id')
        .eq('id', eventId)
        .maybeSingle();
      if (eventError) {
        logSafely(logger, {
          level: 'error',
          event: 'rsvp_chase.event_lookup_failed',
          requestId: res.locals.requestId,
        });
        return void res.status(503).json({ error: 'temporarily_unavailable', requestId: res.locals.requestId });
      }
      if (!event) return void res.status(403).json({ error: 'forbidden', requestId: res.locals.requestId });

      const { count, error } = await userClient
        .from('guests')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId)
        .eq('rsvp_status', 'pending')
        .eq('is_deleted', false);
      if (error) {
        logSafely(logger, {
          level: 'error',
          event: 'rsvp_chase.guest_count_failed',
          requestId: res.locals.requestId,
        });
        return void res.status(503).json({ error: 'temporarily_unavailable', requestId: res.locals.requestId });
      }
      res.json({ eventId, pending: count ?? 0, sent: 0 });
    } catch {
      res.status(503).json({ error: 'temporarily_unavailable', requestId: res.locals.requestId });
    }
  });

  // Public capability read: only an individual invite slug can reveal
  // the minimal guest-facing event details. The database RPC itself returns
  // an explicit allowlist and is executable only by service_role.
  app.get('/rsvp/:slug', limiter('rsvp-read', 30), async (req: Request, res: Response) => {
    const slug = req.params.slug;
    if (!slug || !/^[A-Za-z0-9_-]{8,64}$/.test(slug)) {
      return void res.status(400).json({ ok: false, error: 'invalid_invitation', requestId: res.locals.requestId });
    }

    try {
      const { data, error } = await serviceClient().rpc('guest_invitation_by_slug', {
        p_slug: slug,
      });
      if (error) throw new Error('PUBLIC_INVITATION_LOOKUP_FAILED');

      const row = Array.isArray(data) ? data[0] : data;
      if (!row || typeof row !== 'object') {
        return void res.status(404).json({ ok: false, error: 'invitation_not_found', requestId: res.locals.requestId });
      }

      const candidate = row as Record<string, unknown>;
      const guestName = candidate.guest_name;
      const eventName = candidate.event_name;
      const eventDate = candidate.event_date;
      const venue = candidate.venue;
      const tableId = candidate.table_id;
      const rsvpStatus = candidate.rsvp_status;
      if (
        typeof guestName !== 'string' || !guestName ||
        typeof eventName !== 'string' || !eventName ||
        typeof eventDate !== 'string' || !Number.isFinite(Date.parse(eventDate)) ||
        (venue !== null && typeof venue !== 'string') ||
        (tableId !== null && typeof tableId !== 'string') ||
        !['pending', 'confirmed', 'declined'].includes(String(rsvpStatus))
      ) {
        logSafely(logger, {
          level: 'error',
          event: 'public_invitation.invalid_record',
          requestId: res.locals.requestId,
        });
        return void res.status(503).json({ ok: false, error: 'invitation_temporarily_unavailable', requestId: res.locals.requestId });
      }

      // Do not spread the database response: never forward additional columns
      // if the database function changes in the future.
      return void res.status(200).json({
        ok: true,
        invitation: {
          guestName,
          eventName,
          eventDate,
          venue,
          tableId,
          rsvpStatus,
        },
        requestId: res.locals.requestId,
      });
    } catch {
      logSafely(logger, {
        level: 'error',
        event: 'public_invitation.lookup_failed',
        requestId: res.locals.requestId,
      });
      return void res.status(503).json({ ok: false, error: 'invitation_temporarily_unavailable', requestId: res.locals.requestId });
    }
  });

  app.post('/rsvp', limiter('rsvp', 20), async (req: Request, res: Response) => {
    const { slug, status, dietary } = req.body as {
      slug?: string;
      status?: string;
      dietary?: string;
    };
    if (!slug || typeof slug !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(slug)) {
      return void res.status(400).json({ ok: false, error: 'slug inválido', requestId: res.locals.requestId });
    }
    if (status !== undefined && status !== 'confirmed' && status !== 'declined') {
      return void res.status(400).json({ ok: false, error: 'status inválido', requestId: res.locals.requestId });
    }
    if (dietary !== undefined && (typeof dietary !== 'string' || dietary.length > 200)) {
      return void res.status(400).json({ ok: false, error: 'dietary inválido', requestId: res.locals.requestId });
    }
    try {
      const { data, error } = await serviceClient().rpc('rsvp_by_slug', {
        p_slug: slug,
        p_status: status ?? 'confirmed',
        p_dietary: dietary === undefined ? null : dietary,
      });
      if (error) throw new Error('RSVP_RPC_FAILED');
      if (Number(data ?? 0) < 1) return void res.status(404).json({ ok: false });
      return void res.json({ ok: true });
    } catch {
      logSafely(logger, {
        level: 'error',
        event: 'rsvp.write_failed',
        requestId: res.locals.requestId,
      });
      return void res.status(503).json({ ok: false, error: 'rsvp_unavailable', requestId: res.locals.requestId });
    }
  });

  // Mercado Pago webhooks are signature-verified and durably deduplicated.
  // Verified payment events remain unmapped: this handler never grants access.
  app.post('/webhooks/mercadopago', async (req: Request, res: Response) => {
    const signature = req.headers['x-signature'];
    const requestId = req.headers['x-request-id'];
    const queryId = req.query['data.id'];
    const resourceId = typeof queryId === 'string' ? queryId : '';
    const resourceType = String((req.body as any)?.type ?? req.query.type ?? req.query.topic ?? '');

    if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 200) {
      return void res.status(400).json({ ok: false, error: 'missing_request_id', requestId: res.locals.requestId });
    }
    if (!resourceId || resourceId.length > 128) {
      return void res.status(400).json({ ok: false, error: 'missing_resource_id', requestId: res.locals.requestId });
    }
    if (!deps.mercadoPagoWebhookSecret) {
      return void res.status(503).json({ ok: false, error: 'webhook_not_configured', requestId: res.locals.requestId });
    }
    if (typeof signature !== 'string' ||
        !verifyMercadoPagoSignature(signature, requestId, resourceId, deps.mercadoPagoWebhookSecret)) {
      return void res.status(401).json({ ok: false, error: 'invalid_signature', requestId: res.locals.requestId });
    }

    try {
      let payment: Record<string, unknown> | null = null;
      if (resourceType === 'payment') {
        if (!/^\d+$/.test(resourceId)) {
          return void res.status(400).json({ ok: false, error: 'invalid_payment_id', requestId: res.locals.requestId });
        }
        if (!deps.mercadoPagoAccessToken) {
          return void res.status(503).json({ ok: false, error: 'payment_lookup_not_configured', requestId: res.locals.requestId });
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
        let upstream: Awaited<ReturnType<typeof doFetch>>;
        try {
          upstream = await doFetch(
            `https://api.mercadopago.com/v1/payments/${encodeURIComponent(resourceId)}`,
            {
              headers: {
                Authorization: `Bearer ${deps.mercadoPagoAccessToken}`,
                Accept: 'application/json',
              },
              signal: controller.signal,
            },
          );
        } finally {
          clearTimeout(timer);
        }
        if (!upstream.ok) {
          logSafely(logger, {
            level: 'warn',
            event: 'mercadopago.lookup_failed',
            requestId: res.locals.requestId,
            upstreamStatus: upstream.status,
          });
          return void res.status(502).json({ ok: false, error: 'payment_lookup_failed', requestId: res.locals.requestId });
        }
        const resource = await upstream.json() as Record<string, unknown>;
        if (String(resource.id ?? '') !== resourceId) {
          return void res.status(502).json({ ok: false, error: 'payment_id_mismatch', requestId: res.locals.requestId });
        }
        payment = {
          id: resource.id,
          status: resource.status,
          status_detail: resource.status_detail,
          external_reference: resource.external_reference,
          transaction_amount: resource.transaction_amount,
          currency_id: resource.currency_id,
          live_mode: resource.live_mode,
          date_approved: resource.date_approved,
        };
      }

      const { error } = await serviceClient().from('mercadopago_webhook_events').insert({
        request_id: requestId,
        resource_type: resourceType || 'unknown',
        resource_id: resourceId,
        action: typeof (req.body as any)?.action === 'string' ? (req.body as any).action : null,
        live_mode: typeof payment?.live_mode === 'boolean' ? payment.live_mode : null,
        payment_status: typeof payment?.status === 'string' ? payment.status : null,
        payment_status_detail: typeof payment?.status_detail === 'string' ? payment.status_detail : null,
        external_reference: typeof payment?.external_reference === 'string' ? payment.external_reference : null,
        transaction_amount: typeof payment?.transaction_amount === 'number' ? payment.transaction_amount : null,
        currency_id: typeof payment?.currency_id === 'string' ? payment.currency_id : null,
        date_approved: typeof payment?.date_approved === 'string' ? payment.date_approved : null,
        processing_status: payment ? 'verified_unmapped' : 'verified_unhandled',
      });
      if (error?.code === '23505') {
        return void res.status(200).json({ ok: true, duplicate: true });
      }
      if (error) throw new Error('WEBHOOK_PERSISTENCE_FAILED');
      return void res.status(200).json({
        ok: true,
        stored: true,
        processing: payment ? 'verified_unmapped' : 'verified_unhandled',
      });
    } catch {
      logSafely(logger, {
        level: 'error',
        event: 'mercadopago.webhook_processing_failed',
        requestId: res.locals.requestId,
      });
      return void res.status(503).json({ ok: false, error: 'webhook_temporarily_unavailable', requestId: res.locals.requestId });
    }
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found', requestId: res.locals.requestId });
  });

  // Parser errors preserve client semantics (400/413). Internal errors are
  // logged by class only; messages and stack traces may carry credentials/PII.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const candidate = err as { status?: unknown; type?: unknown; name?: unknown };
    const status = typeof candidate?.status === 'number' ? candidate.status : 500;
    const safeStatus = status === 400 || status === 413 ? status : 500;
    const errorCode = safeStatus === 400
      ? 'invalid_json'
      : safeStatus === 413
        ? 'payload_too_large'
        : 'internal';
    if (safeStatus === 500) {
      logSafely(logger, {
        level: 'error',
        event: 'http.unhandled_error',
        requestId: res.locals.requestId,
        errorType: typeof candidate?.name === 'string' ? candidate.name.slice(0, 80) : 'unknown',
      });
    }
    if (!res.headersSent) {
      res.status(safeStatus).json({ error: errorCode, requestId: res.locals.requestId });
    }
  });

  return app;
}
