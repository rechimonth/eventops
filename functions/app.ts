import express, { Request, Response, NextFunction } from 'express';
import { createClient } from '@supabase/supabase-js';
import { createHmac } from 'node:crypto';
import { buildAppleAppSiteAssociation, buildAssetLinks, type AppLinkAssets } from './appLinks';
import {
  createMercadoPagoPreference,
  fetchMercadoPagoPayment,
  isRetryablePaymentFailure,
  searchAllMercadoPagoPayments,
  type CreatePreferenceResult,
  type FetchPaymentResult,
  type SearchAllPaymentsResult,
} from './mercadopagoClient';
import { buildPreferencePayload, DEFAULT_PREFERENCE_TITLE } from './mercadopagoPreference';
import {
  looksLikeEventId,
  parsePaymentNotification,
  toRecordPaymentArgs,
  type NormalisedPayment,
  type RecordPaymentArgs,
} from './mercadopagoPayment';
import { normaliseSignaturePart, verifyMercadoPagoSignature } from './webhookSignature';

// Ventana de frescura de la firma del webhook. Mercado Pago firma cada intento
// en el momento del envío, así que 5 min no rompe sus reintentos y acota el
// reenvío de una notificación capturada.
const WEBHOOK_TOLERANCE_SECONDS = 300;

// EventOps AI/ops backend (Node ligero), extraído a una factory para poder
// probarlo sin efectos de import (server.ts solo valida env y hace listen).
//
// Endurecimiento (sin dependencias extra):
// - body 10kb, timeout 15s, rate-limit atómico compartido en PostgreSQL, CORS
//   allowlist para la landing
// - /ai/* exige JWT de Supabase (el móvil lo manda como Bearer)
// - /rsvp es público por diseño (capability = slug), con rate-limit propio
// - errores 500 genéricos: nunca stack ni mensajes internos
//
// Autorización de datos por evento (HITO 47):
// - NUNCA se usa service_role para una lectura disparada por el cliente: eso
//   salta RLS y permitía a cualquier usuario autenticado consultar el conteo de
//   RSVP de un evento ajeno. El cliente del usuario (anon + su JWT) deja que RLS
//   decida: dueño y colaboradores (manager/staff) ven el evento; el resto no.

export interface SupabaseLike {
  from(table: string): any;
  rpc(functionName: string, args?: Record<string, unknown>): any;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  /** ISO timestamp when the current window resets. */
  resetAt: string;
}

export interface AppDeps {
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceKey: string;
  groqApiKey?: string;
  groqModel?: string;
  landingOrigin?: string;
  /** HMAC key for the rate-limit bucket hash; defaults to the service key. */
  rateLimitSecret?: string;
  /** Number of trusted proxy hops in front of the app (0 = do not trust XFF). */
  trustProxyHops?: number;
  /** Verifica el JWT y devuelve el usuario, o null si es inválido/expirado. */
  getUser?(token: string): Promise<{ id: string } | null>;
  /** Cliente anon atado al JWT del usuario: aplica RLS como ese usuario. */
  createUserClient?(token: string): SupabaseLike;
  /** Cliente service_role: solo para flujos públicos por capability (POST /rsvp). */
  createServiceClient?(): SupabaseLike;
  /** Rate limiter compartido, inyectable para pruebas deterministas. */
  consumeRateLimit?(keyHash: string, limit: number, windowSeconds: number): Promise<RateLimitDecision>;
  /**
   * Dedupe persistente de entregas del webhook de pagos (HITO 71). Devuelve
   * `true` si el request-id es nuevo y `false` si es una reentrega. Inyectable
   * para pruebas deterministas.
   */
  recordWebhookDelivery?(requestId: string): Promise<boolean>;
  /**
   * Libera la marca de la entrega cuando el procesamiento falló (HITO 72), para
   * que el reintento de Mercado Pago con el mismo request-id no se descarte
   * como duplicado.
   */
  releaseWebhookDelivery?(requestId: string): Promise<void>;
  /** Consulta el pago en la API de Mercado Pago (HITO 72). */
  fetchPayment?(paymentId: string): Promise<FetchPaymentResult>;
  /** Persiste el pago en `private.payments` vía `record_payment` (HITO 72). */
  recordPayment?(payment: NormalisedPayment): Promise<boolean>;
  /** Access token de Mercado Pago para crear preferencias de checkout (HITO 75). */
  mercadopagoAccessToken?: string;
  /** URL https pública a la que Mercado Pago notifica los pagos (HITO 75). */
  mercadopagoNotificationUrl?: string;
  /** URL https de retorno tras pagar (HITO 75). */
  mercadopagoBackUrl?: string;
  /** Crea la preferencia de checkout (HITO 75), inyectable para pruebas. */
  createPreference?(payload: unknown): Promise<CreatePreferenceResult>;
  /** Busca en Mercado Pago los pagos de un evento (HITO 77/HITO 83), inyectable. */
  searchPayments?(
    externalReference: string,
    options?: { startOffset?: number },
  ): Promise<SearchAllPaymentsResult>;
  /**
   * Cursor persistente del barrido de conciliación (HITO 83). Inyectable para
   * pruebas deterministas; por defecto habla con `private.payment_reconcile_cursors`
   * vía RPC `service_role`.
   */
  getReconcileCursor?(eventId: string): Promise<number>;
  setReconcileCursor?(eventId: string, nextOffset: number, total: number | null): Promise<void>;
  /** LLM inyectable (Groq por defecto). */
  llm?(prompt: string, input: string): Promise<string>;
  fetchImpl?: typeof fetch;
  /** Identidad del binario para los `.well-known` de Universal/App Links. */
  appLinks?: AppLinkAssets;
}

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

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
    const t = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await doFetch(GROQ_URL, {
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
      if (!r.ok) throw new Error(`AI_UPSTREAM_${r.status}`);
      const j: any = await r.json();
      const text = j.choices?.[0]?.message?.content;
      if (!text) throw new Error('AI_EMPTY');
      return text;
    } finally {
      clearTimeout(t);
    }
  };
}

function rateLimitRow(value: unknown): RateLimitDecision | null {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== 'object') return null;
  const candidate = row as Record<string, unknown>;
  if (typeof candidate.allowed !== 'boolean') return null;
  const remaining = Number(candidate.remaining);
  const resetAt =
    typeof candidate.reset_at === 'string'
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
  const createPreference =
    deps.createPreference ??
    ((payload: unknown): Promise<CreatePreferenceResult> =>
      createMercadoPagoPreference({
        payload,
        accessToken: deps.mercadopagoAccessToken,
        fetchImpl: doFetch,
      }));
  const limitSecret = deps.rateLimitSecret || deps.supabaseServiceKey;

  let cachedServiceClient: SupabaseLike | undefined;
  const serviceClient = (): SupabaseLike => {
    if (!cachedServiceClient) cachedServiceClient = createServiceClient();
    return cachedServiceClient;
  };

  // Contador compartido en PostgreSQL (migración 0019). Si la base no responde,
  // el límite falla cerrado (503) en vez de degradar a un cupo por proceso que
  // el atacante puede multiplicar con réplicas.
  const consumeRateLimit =
    deps.consumeRateLimit ??
    (async (keyHash: string, limit: number, windowSeconds: number): Promise<RateLimitDecision> => {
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
  app.use(express.json({ limit: '10kb' }));

  // Timeout por request: un Groq caído no cuelga el proceso.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    const t = setTimeout(() => {
      if (!res.headersSent) res.status(503).json({ error: 'timeout' });
    }, 15000);
    res.on('finish', () => clearTimeout(t));
    next();
  });

  // CORS solo para la landing pública (el móvil/RN no necesita CORS).
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    const allowed = (deps.landingOrigin ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (origin && allowed.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.method === 'OPTIONS') return void res.sendStatus(204);
    next();
  });

  // Sondas: `live` solo prueba el proceso; `ready` prueba la dependencia real
  // (la RPC exige service_role y no expone detalles).
  app.get('/health/live', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/health/ready', async (_req: Request, res: Response) => {
    try {
      const { data, error } = await serviceClient().rpc('backend_healthcheck');
      if (error || data !== true) return void res.status(503).json({ status: 'not_ready' });
      return void res.status(200).json({ status: 'ready' });
    } catch {
      return void res.status(503).json({ status: 'not_ready' });
    }
  });

  // HITO 68: estado del job de poda del limitador. Devuelve solo un código de
  // estado y un motivo (nunca el comando, el schedule ni el error crudo): la
  // sonda es operativa, no un panel. 200 si el job está sano, 503 si no.
  app.get('/health/cron', async (_req: Request, res: Response) => {
    try {
      const { data, error } = await serviceClient().rpc('prune_job_health');
      if (error || !data || typeof data !== 'object') {
        return void res.status(503).json({ status: 'unknown', reason: 'probe_failed' });
      }
      const healthy = (data as { healthy?: unknown }).healthy === true;
      const rawReason = (data as { reason?: unknown }).reason;
      const reason = typeof rawReason === 'string' ? rawReason : healthy ? 'ok' : 'unhealthy';
      return void res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', reason });
    } catch {
      return void res.status(503).json({ status: 'unknown', reason: 'probe_failed' });
    }
  });

  // HITO 66: Universal/App Links. Sin `appLinks` (o con datos incompletos) el
  // documento es inválido y se responde 404: nunca se publica un AASA con
  // relleno, porque el SO lo rechaza y el enlace sigue abriendo el navegador.
  app.get('/.well-known/apple-app-site-association', (_req: Request, res: Response) => {
    const doc = deps.appLinks ? buildAppleAppSiteAssociation(deps.appLinks) : null;
    if (!doc) return void res.status(404).end();
    // Apple exige `application/json` y ningún redirect en esta ruta.
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return void res.status(200).send(JSON.stringify(doc));
  });

  app.get('/.well-known/assetlinks.json', (_req: Request, res: Response) => {
    const doc = deps.appLinks ? buildAssetLinks(deps.appLinks) : null;
    if (!doc) return void res.status(404).end();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return void res.status(200).send(JSON.stringify(doc));
  });

  // Rate-limit atómico compartido: el cupo se cuenta en PostgreSQL por
  // (bucket, IP hasheada). Una caída de la base devuelve 503 (falla cerrado).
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
          return void res.status(429).json({ error: 'rate_limited' });
        }
        next();
      } catch {
        return void res.status(503).json({ error: 'rate_limit_unavailable' });
      }
    };
  }

  // Auth: JWT de Supabase como Bearer. 401 sin PII ni detalles.
  async function requireUser(req: Request, res: Response, next: NextFunction) {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return void res.status(401).json({ error: 'unauthorized' });
    try {
      const user = await getUser(token);
      if (!user) return void res.status(401).json({ error: 'unauthorized' });
      res.locals.userId = user.id;
      res.locals.token = token;
      next();
    } catch {
      return void res.status(401).json({ error: 'unauthorized' });
    }
  }

  // Boundary Manager: 3 respuestas diplomáticas pero firmes.
  app.post('/ai/boundary', limiter('ai', 10), requireUser, async (req: Request, res: Response) => {
    try {
      const out = await llm(
        'Eres un mediador diplomático de bodas. Devuelve 3 opciones cortas (firme, cálida, neutra) para poner límites sin conflicto.',
        String(req.body.input ?? '').slice(0, 2000),
      );
      res.json({ options: out });
    } catch {
      res.status(502).json({ error: 'IA no disponible' });
    }
  });

  // Scraper: PROVISORIO y honesto (sin rangos inventados). Devuelve pista
  // real cuando puede; el front lo muestra como "provisional".
  app.post('/ai/scraper', limiter('ai', 10), requireUser, async (req: Request, res: Response) => {
    const uas = ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Mozilla/5.0 (Linux; Android 14)'];
    const ua = uas[Math.floor(Math.random() * uas.length)];
    const q = String(req.body.query ?? '').slice(0, 200);
    try {
      const r = await doFetch(
        `https://api.duckduckgo.com/?q=${encodeURIComponent(q + ' precio casamiento')}&format=json`,
        { headers: { 'User-Agent': ua } },
      );
      const j: any = await r.json();
      res.json({
        query: q,
        hint: String(j.AbstractText ?? '').slice(0, 200) || 'usar Casamientos.com.ar/Zankyou para detalle',
        provisional: true,
      });
    } catch {
      res.json({ query: q, hint: '', provisional: true });
    }
  });

  // WhatsApp Ops: SOLO cuenta pendientes (sin PII en la respuesta).
  // HITO 47: se cuenta con el JWT del usuario, no con service_role. Si el evento
  // no es visible para él (RLS no devuelve la fila), 403. Así el dueño y sus
  // colaboradores (manager/staff) consultan; un tercero no ve ni el conteo.
  app.post('/ai/rsvp-chase', limiter('ai', 10), requireUser, async (req: Request, res: Response) => {
    const eventId = String(req.body.eventId ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(eventId)) return void res.status(400).json({ error: 'eventId inválido' });
    try {
      const userClient = createUserClient(res.locals.token);
      const { data: event, error: evError } = await userClient
        .from('events')
        .select('id')
        .eq('id', eventId)
        .maybeSingle();
      if (evError) return void res.status(500).json({ error: 'internal' });
      if (!event) return void res.status(403).json({ error: 'forbidden' });

      const { count, error } = await userClient
        .from('guests')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId)
        .eq('rsvp_status', 'pending')
        .eq('is_deleted', false);
      if (error) return void res.status(500).json({ error: 'internal' });
      res.json({ eventId, pending: count ?? 0, sent: 0 });
    } catch {
      res.status(500).json({ error: 'internal' });
    }
  });

  // Lectura pública por capability: solo un slug de invitación válido revela
  // los datos mínimos del evento. La RPC devuelve una lista blanca y solo la
  // ejecuta service_role; nunca se abre `guests`/`events` a anon.
  app.get('/rsvp/:slug', limiter('rsvp-read', 30), async (req: Request, res: Response) => {
    const slug = req.params.slug;
    if (!slug || !/^[A-Za-z0-9_-]{8,64}$/.test(slug)) {
      return void res.status(400).json({ ok: false, error: 'invalid_invitation' });
    }
    try {
      const { data, error } = await serviceClient().rpc('guest_invitation_by_slug', { p_slug: slug });
      if (error) throw new Error('PUBLIC_INVITATION_LOOKUP_FAILED');

      const row = Array.isArray(data) ? data[0] : data;
      if (!row || typeof row !== 'object') {
        return void res.status(404).json({ ok: false, error: 'invitation_not_found' });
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
        return void res.status(503).json({ ok: false, error: 'invitation_temporarily_unavailable' });
      }

      // No se hace spread de la fila: si la RPC agrega columnas, no se filtran.
      return void res.status(200).json({
        ok: true,
        invitation: { guestName, eventName, eventDate, venue, tableId, rsvpStatus },
      });
    } catch {
      return void res.status(503).json({ ok: false, error: 'invitation_temporarily_unavailable' });
    }
  });

  // RSVP inbound: solo con slug de invitación (nunca por teléfono). Público por
  // capability: aquí sí se usa service_role, pero acotado al slug exacto.
  app.post('/rsvp', limiter('rsvp', 20), async (req: Request, res: Response) => {
    const { slug, status, dietary } = req.body as { slug?: string; status?: string; dietary?: string };
    if (!slug || typeof slug !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(slug)) {
      return void res.status(400).json({ ok: false, error: 'slug inválido' });
    }
    if (status !== undefined && status !== 'confirmed' && status !== 'declined') {
      return void res.status(400).json({ ok: false, error: 'status inválido' });
    }
    try {
      const sb = createServiceClient();
      // La escritura pública pasa por `rsvp_by_slug` (0012), no por un UPDATE
      // directo: la función adelanta `last_write_at` por encima del reloj del
      // cliente (un teléfono adelantado hacía que el trigger LWW de 0011
      // descartara el RSVP y el invitado recibiera un 404), marca
      // `last_writer = 'public:rsvp'` y no resucita invitados ni eventos
      // borrados. `p_dietary: null` conserva la dieta guardada (HITO 63).
      const { data, error } = await sb.rpc('rsvp_by_slug', {
        p_slug: slug,
        p_status: status ?? 'confirmed',
        p_dietary: typeof dietary === 'string' ? dietary : null,
      });
      if (error) throw error;
      const updated = typeof data === 'number' ? data : Number(data ?? 0);
      // Una respuesta que no es un contador no se interpreta como "no existe":
      // decirle al invitado que su enlace no sirve sería mentir.
      if (!Number.isFinite(updated)) throw new Error('RSVP_RESPONSE_INVALID');
      if (updated === 0) return void res.status(404).json({ ok: false });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ ok: false });
    }
  });

  // Anti-replay persistente (HITO 71): la marca de entregas vive en PostgreSQL
  // (private.webhook_events) vía `record_webhook_delivery`, no en un Map por
  // proceso. Así una reentrega no se re-procesa en otra réplica ni tras reiniciar.
  const recordWebhookDelivery =
    deps.recordWebhookDelivery ??
    (async (requestId: string): Promise<boolean> => {
      const { data, error } = await serviceClient().rpc('record_webhook_delivery', {
        p_request_id: requestId,
      });
      if (error) throw new Error('WEBHOOK_DEDUPE_STORAGE_FAILED');
      if (typeof data !== 'boolean') throw new Error('WEBHOOK_DEDUPE_RESPONSE_INVALID');
      return data;
    });

  // Webhook Mercado Pago (HITO 70): firma HMAC-SHA256 del formato vigente
  // (`x-signature: ts=…,v1=…` sobre `id:<data.id>;request-id:<rid>;ts:<ts>;`).
  // El secreto ya no se compara en claro: sin firma válida no hay respuesta 200.
  // HITO 72: además de acusar recibo, lee el pago en la API y lo persiste.
  const releaseWebhookDelivery =
    deps.releaseWebhookDelivery ??
    (async (requestId: string): Promise<void> => {
      const { error } = await serviceClient().rpc('release_webhook_delivery', {
        p_request_id: requestId,
      });
      if (error) throw new Error('WEBHOOK_RELEASE_FAILED');
    });

  const fetchPayment =
    deps.fetchPayment ??
    ((paymentId: string): Promise<FetchPaymentResult> =>
      fetchMercadoPagoPayment({
        paymentId,
        accessToken: process.env.MERCADOPAGO_ACCESS_TOKEN,
        fetchImpl: doFetch,
      }));

  const recordPayment =
    deps.recordPayment ??
    (async (payment: NormalisedPayment): Promise<boolean> => {
      const args: RecordPaymentArgs = toRecordPaymentArgs(payment);
      const { data, error } = await serviceClient().rpc('record_payment', args);
      if (error) throw new Error('PAYMENT_STORAGE_FAILED');
      if (typeof data !== 'boolean') throw new Error('PAYMENT_STORAGE_RESPONSE_INVALID');
      return data;
    });

  // HITO 77: búsqueda en Mercado Pago de los pagos de un evento, para
  // reconciliar entregas del webhook que se perdieron (sus reintentos son
  // finitos). Reusa la normalización y `record_payment` del HITO 72.
  //
  // HITO 83: acepta un offset de arranque, para continuar un barrido anterior
  // en vez de volver a recorrer siempre el mismo tramo.
  const searchPayments =
    deps.searchPayments ??
    ((externalReference: string, options?: { startOffset?: number }) =>
      searchAllMercadoPagoPayments({
        externalReference,
        accessToken: process.env.MERCADOPAGO_ACCESS_TOKEN,
        fetchImpl: doFetch,
        startOffset: options?.startOffset,
      }));

  // HITO 83: cursor del barrido de conciliación. Vive en `private` y sólo
  // `service_role` puede ejecutar las RPC; la pertenencia del evento ya se
  // comprobó arriba con el cliente del usuario y RLS. Un valor raro se trata
  // como "sin cursor" (empezar de cero repite trabajo idempotente, no pierde
  // pagos).
  const getReconcileCursor =
    deps.getReconcileCursor ??
    (async (eventId: string): Promise<number> => {
      const { data, error } = await serviceClient().rpc('payment_reconcile_cursor', {
        p_event_id: eventId,
      });
      if (error) throw new Error('CURSOR_READ_FAILED');
      const value = typeof data === 'number' ? data : Number(data ?? 0);
      return Number.isInteger(value) && value >= 0 ? value : 0;
    });

  const setReconcileCursor =
    deps.setReconcileCursor ??
    (async (eventId: string, nextOffset: number, total: number | null): Promise<void> => {
      const { error } = await serviceClient().rpc('set_payment_reconcile_cursor', {
        p_event_id: eventId,
        p_next_offset: nextOffset,
        p_total: total,
      });
      if (error) throw new Error('CURSOR_WRITE_FAILED');
    });

  // HITO 75: checkout propio del organizador. Crea una preferencia de Mercado
  // Pago con `external_reference = event_id`, para que el pago que llegue luego
  // por webhook (HITO 72) se enlace solo al evento correcto.
  //
  // Autorización: JWT del usuario + RLS. La pertenencia se comprueba con el
  // cliente del usuario (anon + su JWT): si el evento no es visible, RLS no
  // devuelve la fila y se responde 403. Nunca se usa service_role aquí.
  app.post('/payments/checkout', limiter('checkout', 20), requireUser, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const eventId = typeof body.eventId === 'string' ? body.eventId : '';
    const rawTitle = typeof body.title === 'string' ? body.title : '';
    const built = buildPreferencePayload({
      eventId,
      title: rawTitle.trim() ? rawTitle : DEFAULT_PREFERENCE_TITLE,
      amount: body.amount,
      currency: typeof body.currency === 'string' ? body.currency : '',
      notificationUrl: deps.mercadopagoNotificationUrl,
      backUrl: deps.mercadopagoBackUrl,
    });
    if (!built.ok) return void res.status(400).json({ ok: false, error: built.reason });

    try {
      const userClient = createUserClient(res.locals.token);
      const { data: event, error } = await userClient
        .from('events')
        .select('id')
        .eq('id', eventId)
        .maybeSingle();
      if (error) return void res.status(500).json({ ok: false, error: 'internal' });
      if (!event) return void res.status(403).json({ ok: false, error: 'forbidden' });

      const created = await createPreference(built.payload);
      if (!created.ok) {
        // `missing_token` es configuración del servidor (no del request): 503
        // para que un reintento tras arreglar el token funcione. El resto es
        // fallo del upstream → 502. No se filtra el motivo crudo al cliente.
        console.warn('[payments/checkout] no se pudo crear la preferencia:', created.reason);
        return void res
          .status(created.reason === 'missing_token' ? 503 : 502)
          .json({ ok: false, error: 'checkout_unavailable' });
      }

      return void res.status(201).json({
        ok: true,
        preferenceId: created.preferenceId,
        initPoint: created.initPoint,
        sandboxInitPoint: created.sandboxInitPoint,
      });
    } catch {
      return void res.status(500).json({ ok: false, error: 'internal' });
    }
  });

  // HITO 77: reconciliar cobros perdidos.
  //
  // El webhook (HITO 72) sólo persiste un pago si Mercado Pago llega a
  // notificar; sus reintentos son finitos. Aquí el dueño pide "revisá qué pagos
  // tiene este evento" y los que falten se registran con el mismo
  // `record_payment` (LWW y estados finales intactos).
  //
  // Autorización: JWT + RLS con el cliente del usuario, igual que el checkout.
  // La búsqueda se filtra por `external_reference = event_id`, pero además se
  // verifica pago por pago antes de escribirlo: un resultado ajeno que el
  // upstream devuelva no se guarda. `service_role` sólo aparece en
  // `record_payment`, que es su único escritor legítimo.
  app.post('/payments/reconcile', limiter('reconcile', 10), requireUser, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const eventId = typeof body.eventId === 'string' ? body.eventId : '';
    if (!looksLikeEventId(eventId)) {
      return void res.status(400).json({ ok: false, error: 'invalid_event_id' });
    }

    try {
      const userClient = createUserClient(res.locals.token);
      const { data: event, error } = await userClient
        .from('events')
        .select('id')
        .eq('id', eventId)
        .maybeSingle();
      if (error) return void res.status(500).json({ ok: false, error: 'internal' });
      if (!event) return void res.status(403).json({ ok: false, error: 'forbidden' });

      // HITO 83: el barrido continúa donde quedó la vez anterior. Sin cursor,
      // un evento con más pagos que el techo revisaba siempre las mismas
      // primeras páginas y los del final nunca entraban al libro. Si el cursor
      // no se puede leer se barre desde el principio: repetir trabajo es
      // idempotente, dejar pagos sin revisar no.
      let startOffset = 0;
      try {
        startOffset = await getReconcileCursor(eventId);
      } catch (error) {
        console.error(
          '[payments/reconcile] no se pudo leer el cursor:',
          error instanceof Error ? error.message : error,
        );
      }

      const found = await searchPayments(eventId, { startOffset });
      if (!found.ok) {
        console.warn('[payments/reconcile] búsqueda fallida:', found.reason);
        return void res
          .status(found.reason === 'missing_token' ? 503 : 502)
          .json({ ok: false, error: 'reconcile_unavailable' });
      }

      let applied = 0;
      let failed = 0;
      let foreign = 0;
      for (const payment of found.payments) {
        if (payment.externalReference !== eventId) {
          foreign += 1;
          continue;
        }
        try {
          if (await recordPayment(payment)) applied += 1;
        } catch (error) {
          failed += 1;
          console.error(
            '[payments/reconcile] no se pudo guardar un pago:',
            error instanceof Error ? error.message : error,
          );
        }
      }

      const nextOffset =
        Number.isInteger(found.nextOffset) && found.nextOffset >= 0 ? found.nextOffset : 0;
      try {
        await setReconcileCursor(eventId, nextOffset, found.total);
      } catch (error) {
        // Los pagos ya quedaron registrados: responder error mentiría sobre el
        // resultado. Sin cursor, la próxima corrida repite el mismo tramo.
        console.error(
          '[payments/reconcile] no se pudo guardar el cursor:',
          error instanceof Error ? error.message : error,
        );
      }

      return void res.status(200).json({
        ok: true,
        found: found.payments.length,
        applied,
        failed,
        foreign,
        skipped: found.skipped,
        // Dónde sigue el próximo barrido; `0` significa que éste llegó al final.
        nextOffset,
        // HITO 79: el barrido tiene un techo. Si quedaron páginas sin pedir se
        // dice explícitamente; nunca se presenta como una revisión completa.
        ...(found.truncated === true ? { truncated: true } : {}),
      });
    } catch {
      return void res.status(500).json({ ok: false, error: 'internal' });
    }
  });

  app.post('/webhooks/mercadopago', async (req: Request, res: Response) => {
    const dataId = (req.query['data.id'] ?? req.query.data_id ?? req.query.id) as
      | string
      | string[]
      | undefined;
    const verdict = verifyMercadoPagoSignature({
      xSignature: req.headers['x-signature'],
      xRequestId: req.headers['x-request-id'],
      dataId,
      secret: process.env.MERCADOPAGO_WEBHOOK_SECRET,
      toleranceSeconds: WEBHOOK_TOLERANCE_SECONDS,
      now: Date.now(),
    });
    if (!verdict.ok) {
      // El motivo queda en logs de ops; la respuesta no revela detalles.
      console.warn('[webhooks/mercadopago] firma rechazada:', verdict.reason);
      return void res.status(401).json({ ok: false });
    }
    const rid = normaliseSignaturePart(req.headers['x-request-id']);
    if (!rid) return void res.status(400).json({ ok: false });
    let isNew: boolean;
    try {
      isNew = await recordWebhookDelivery(rid);
    } catch {
      // Sin poder registrar la entrega no hay dedupe fiable: 503 para que
      // Mercado Pago reintente. Cuando la base vuelva, la marca se aplica.
      return void res.status(503).json({ ok: false });
    }
    // Reentrega de Mercado Pago: se acusa recibo (200) para cortar los reintentos;
    // responder 401 sólo lograba que reintentara durante horas.
    if (!isNew) return void res.json({ ok: true, duplicate: true });

    // A partir de aquí la marca está tomada: si algo falla hay que liberarla o
    // el reintento de Mercado Pago se acusaría como duplicado y el pago no se
    // procesaría nunca.
    const abandon = async (returnReason: string) => {
      try {
        await releaseWebhookDelivery(rid);
      } catch (error) {
        // La marca queda tomada: el próximo reintento no se procesará. Se
        // registra para que ops lo vea (no hay forma de arreglarlo desde aquí).
        console.error(
          '[webhooks/mercadopago] no se pudo liberar la entrega:',
          error instanceof Error ? error.message : error,
        );
      }
      res.status(503).json({ ok: false, retry: true, reason: returnReason });
    };

    const notification = parsePaymentNotification({ query: req.query, body: req.body });
    if (notification.topic !== 'payment') {
      // Otros tópicos (merchant_order, plan…) se acusan sin procesarlos: este
      // endpoint sólo mantiene el libro de pagos.
      return void res.json({ ok: true, ignored: notification.topic });
    }

    const paymentId = notification.dataId ?? normaliseSignaturePart(dataId);
    if (!paymentId) {
      // Sin `data.id` no hay recurso que consultar; reintentar no lo cambia.
      console.warn('[webhooks/mercadopago] notificación de pago sin data.id');
      return void res.json({ ok: true, ignored: 'missing_payment_id' });
    }

    const fetched = await fetchPayment(paymentId);
    if (!fetched.ok) {
      if (!isRetryablePaymentFailure(fetched.reason)) {
        console.warn('[webhooks/mercadopago] pago no consultable:', fetched.reason, paymentId);
        return void res.json({ ok: true, ignored: fetched.reason });
      }
      console.warn('[webhooks/mercadopago] fallo transitorio consultando el pago:', fetched.reason);
      return void abandon(fetched.reason);
    }

    let applied: boolean;
    try {
      applied = await recordPayment(fetched.payment);
    } catch (error) {
      console.error(
        '[webhooks/mercadopago] no se pudo guardar el pago:',
        error instanceof Error ? error.message : error,
      );
      return void abandon('storage_failed');
    }

    // `applied: false` = la notificación era más vieja que lo guardado; es un
    // resultado normal (llegan desordenadas), no un error.
    res.json({ ok: true, applied });
  });

  // Handler final: nunca stack ni mensajes internos.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[api]', err instanceof Error ? err.message : err);
    if (!res.headersSent) res.status(500).json({ error: 'internal' });
  });

  return app;
}
