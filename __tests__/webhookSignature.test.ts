// HITO 70: el webhook de Mercado Pago aceptaba el header `x-signature` como un
// bearer estático (`sig !== process.env.MERCADOPAGO_WEBHOOK_SECRET`). Eso no
// autenticaba el contenido ni el momento: quien viera el secreto una vez podía
// firmar cualquier notificación, y una capturada se reenviaba cambiando
// `x-request-id`. Estos tests fijan el formato vigente (HMAC-SHA256 sobre
// `id:<data.id>;request-id:<rid>;ts:<ts>;`), la comparación en tiempo constante
// y la ventana de frescura, en el módulo puro y por HTTP en la ruta real.

import http from 'http';
import { AddressInfo } from 'net';
import {
  buildManifest,
  constantTimeEqualsHex,
  normaliseSignaturePart,
  parseSignatureHeader,
  signManifest,
  verifyMercadoPagoSignature,
} from '../functions/webhookSignature';
import { createApp, type AppDeps } from '../functions/app';

const SECRET = 'clave-de-firma-de-la-aplicacion';
const TS = 1704908010;
const DATA_ID = '999999999';
const RID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function headerFor(opts: {
  ts?: number;
  dataId?: string;
  requestId?: string;
  secret?: string;
} = {}): string {
  const ts = String(opts.ts ?? TS);
  // `in` en vez de `??`: un `undefined` explícito significa "firmá sin ese par".
  const dataId = 'dataId' in opts ? opts.dataId : DATA_ID;
  const requestId = 'requestId' in opts ? opts.requestId : RID;
  const manifest = buildManifest(dataId, requestId, ts);
  return `ts=${ts},v1=${signManifest(opts.secret ?? SECRET, manifest)}`;
}

describe('manifest firmado (paridad con el SDK oficial)', () => {
  it('incluye id, request-id y ts con `;` final', () => {
    expect(buildManifest(DATA_ID, RID, String(TS))).toBe(
      `id:${DATA_ID};request-id:${RID};ts:${TS};`,
    );
  });

  it('omite los pares sin valor, pero nunca `ts`', () => {
    expect(buildManifest(undefined, RID, String(TS))).toBe(`request-id:${RID};ts:${TS};`);
    expect(buildManifest(DATA_ID, undefined, String(TS))).toBe(`id:${DATA_ID};ts:${TS};`);
    expect(buildManifest(undefined, undefined, String(TS))).toBe(`ts:${TS};`);
  });

  it('parsea ts y vN ignorando claves desconocidas y mayúsculas', () => {
    const parsed = parseSignatureHeader('ts=1704908010,V1=abc,foo=bar,basura');
    expect(parsed.ts).toBe('1704908010');
    expect(parsed.hashes).toEqual({ v1: 'abc' });
  });

  it('normaliza headers en array y descarta vacíos', () => {
    expect(normaliseSignaturePart(['  ts=1  ', 'otro'])).toBe('ts=1');
    expect(normaliseSignaturePart('   ')).toBeUndefined();
    expect(normaliseSignaturePart(null)).toBeUndefined();
  });

  it('compara en tiempo constante sin lanzar por longitud distinta', () => {
    expect(constantTimeEqualsHex('abcd', 'abcd')).toBe(true);
    expect(constantTimeEqualsHex('abcd', 'abce')).toBe(false);
    expect(constantTimeEqualsHex('abcd', 'abcdef')).toBe(false);
  });
});

describe('verifyMercadoPagoSignature', () => {
  it('acepta una firma válida dentro de la ventana', () => {
    const verdict = verifyMercadoPagoSignature({
      xSignature: headerFor(),
      xRequestId: RID,
      dataId: DATA_ID,
      secret: SECRET,
      toleranceSeconds: 300,
      now: TS * 1000,
    });
    expect(verdict).toEqual({ ok: true });
  });

  it('rechaza si cambia el cuerpo identificado (data.id)', () => {
    const verdict = verifyMercadoPagoSignature({
      xSignature: headerFor(),
      xRequestId: RID,
      dataId: '111',
      secret: SECRET,
    });
    expect(verdict).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('rechaza si cambia el x-request-id firmado', () => {
    const verdict = verifyMercadoPagoSignature({
      xSignature: headerFor(),
      xRequestId: 'otro-request-id',
      dataId: DATA_ID,
      secret: SECRET,
    });
    expect(verdict).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('rechaza con otro secreto', () => {
    const verdict = verifyMercadoPagoSignature({
      xSignature: headerFor({ secret: 'secreto-equivocado' }),
      xRequestId: RID,
      dataId: DATA_ID,
      secret: SECRET,
    });
    expect(verdict).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('falla cerrado sin secreto configurado', () => {
    expect(
      verifyMercadoPagoSignature({
        xSignature: headerFor({ secret: '' }),
        xRequestId: RID,
        dataId: DATA_ID,
        secret: undefined,
      }),
    ).toEqual({ ok: false, reason: 'missing_secret' });
    expect(
      verifyMercadoPagoSignature({ xSignature: headerFor({ secret: '' }), xRequestId: RID, dataId: DATA_ID, secret: '  ' }),
    ).toEqual({ ok: false, reason: 'missing_secret' });
  });

  it('distingue header ausente, malformado, sin ts y sin v1', () => {
    const base = { xRequestId: RID, dataId: DATA_ID, secret: SECRET };
    expect(verifyMercadoPagoSignature({ ...base })).toEqual({
      ok: false,
      reason: 'missing_signature_header',
    });
    expect(verifyMercadoPagoSignature({ ...base, xSignature: '   ' })).toEqual({
      ok: false,
      reason: 'missing_signature_header',
    });
    expect(verifyMercadoPagoSignature({ ...base, xSignature: 'basura' })).toEqual({
      ok: false,
      reason: 'malformed_signature_header',
    });
    expect(verifyMercadoPagoSignature({ ...base, xSignature: 'v1=abc' })).toEqual({
      ok: false,
      reason: 'missing_timestamp',
    });
    expect(verifyMercadoPagoSignature({ ...base, xSignature: 'ts=abc,v1=deadbeef' })).toEqual({
      ok: false,
      reason: 'malformed_signature_header',
    });
    expect(verifyMercadoPagoSignature({ ...base, xSignature: `ts=${TS},v2=deadbeef` })).toEqual({
      ok: false,
      reason: 'missing_hash',
    });
  });

  it('rechaza una firma vieja fuera de la ventana y acepta el borde', () => {
    const stale = verifyMercadoPagoSignature({
      xSignature: headerFor(),
      xRequestId: RID,
      dataId: DATA_ID,
      secret: SECRET,
      toleranceSeconds: 300,
      now: (TS + 301) * 1000,
    });
    expect(stale).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });

    const boundary = verifyMercadoPagoSignature({
      xSignature: headerFor(),
      xRequestId: RID,
      dataId: DATA_ID,
      secret: SECRET,
      toleranceSeconds: 300,
      now: (TS + 300) * 1000,
    });
    expect(boundary).toEqual({ ok: true });
  });

  it('rechaza una firma futura más allá de la ventana', () => {
    const verdict = verifyMercadoPagoSignature({
      xSignature: headerFor(),
      xRequestId: RID,
      dataId: DATA_ID,
      secret: SECRET,
      toleranceSeconds: 300,
      now: (TS - 301) * 1000,
    });
    expect(verdict).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
  });
});

async function withWebhookServer(
  env: { secret?: string | undefined },
  fn: (port: number) => Promise<void>,
  extraDeps: Partial<AppDeps> = {},
): Promise<void> {
  const previous = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  if (env.secret === undefined) delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
  else process.env.MERCADOPAGO_WEBHOOK_SECRET = env.secret;

  // El dedupe real vive en PostgreSQL (private.webhook_events vía
  // record_webhook_delivery). Aquí lo simulamos con un Set por servidor para
  // ejercitar el camino persistente: primera entrega = nueva, repetida = duplicada.
  const seen = new Set<string>();
  const deps: AppDeps = {
    supabaseUrl: 'http://localhost',
    supabaseAnonKey: 'anon',
    supabaseServiceKey: 'service',
    getUser: async () => null,
    createUserClient: () => ({ from: () => ({}), rpc: async () => ({ data: null, error: null }) }),
    createServiceClient: () => ({
      from: () => ({}),
      rpc: async (name: string, args?: Record<string, unknown>) => {
        if (name === 'record_webhook_delivery') {
          const id = String(args?.p_request_id);
          if (seen.has(id)) return { data: false, error: null };
          seen.add(id);
          return { data: true, error: null };
        }
        return { data: null, error: null };
      },
    }),
    consumeRateLimit: async () => ({ allowed: true, remaining: 9, resetAt: new Date().toISOString() }),
    fetchImpl: (async () => ({ ok: true, json: async () => ({}) })) as any,
    // HITO 72: la ruta ahora consulta el pago y lo persiste. Estos dos dobles
    // dejan que las pruebas de firma/dedupe sigan aislando su propio contrato.
    fetchPayment: async (paymentId: string) => ({
      ok: true,
      payment: {
        id: paymentId,
        status: 'approved',
        statusDetail: 'accredited',
        externalReference: null,
        amount: 1500,
        currency: 'ARS',
        liveMode: false,
        lastUpdated: '2026-12-26T00:00:00.000Z',
      },
    }),
    recordPayment: async () => true,
    releaseWebhookDelivery: async (requestId: string) => {
      seen.delete(requestId);
    },
    ...extraDeps,
  };

  const server = createApp(deps).listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previous === undefined) delete process.env.MERCADOPAGO_WEBHOOK_SECRET;
    else process.env.MERCADOPAGO_WEBHOOK_SECRET = previous;
  }
}

function post(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; json: any }> {
  const data = JSON.stringify({ type: 'payment', data: { id: DATA_ID } });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          ...headers,
        },
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json: any = null;
          try {
            json = buf ? JSON.parse(buf) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

const PATH = `/webhooks/mercadopago?data.id=${DATA_ID}`;

describe('POST /webhooks/mercadopago (ruta real)', () => {
  // El handler loguea el motivo de cada rechazo; en los tests de rechazo ese
  // ruido tapa fallos reales, así que se silencia sólo el warn.
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it('acepta la firma vigente y acusa recibo', async () => {
    await withWebhookServer({ secret: SECRET }, async (port) => {
      const now = Math.floor(Date.now() / 1000);
      const res = await post(port, PATH, {
        'x-signature': headerFor({ ts: now }),
        'x-request-id': RID,
      });
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true, applied: true });
    });
  });

  it('una reentrega del mismo request-id es 200 idempotente, no 401', async () => {
    await withWebhookServer({ secret: SECRET }, async (port) => {
      const now = Math.floor(Date.now() / 1000);
      const headers = { 'x-signature': headerFor({ ts: now }), 'x-request-id': RID };
      const first = await post(port, PATH, headers);
      const second = await post(port, PATH, headers);
      expect(first.json).toEqual({ ok: true, applied: true });
      expect(second.status).toBe(200);
      expect(second.json).toEqual({ ok: true, duplicate: true });
    });
  });

  it('rechaza el secreto enviado en claro (contrato viejo)', async () => {
    await withWebhookServer({ secret: SECRET }, async (port) => {
      const res = await post(port, PATH, { 'x-signature': SECRET, 'x-request-id': RID });
      expect(res.status).toBe(401);
      expect(res.json).toEqual({ ok: false });
    });
  });

  it('rechaza una firma vieja fuera de la ventana de 5 min', async () => {
    await withWebhookServer({ secret: SECRET }, async (port) => {
      const stale = Math.floor(Date.now() / 1000) - 400;
      const res = await post(port, PATH, {
        'x-signature': headerFor({ ts: stale }),
        'x-request-id': RID,
      });
      expect(res.status).toBe(401);
    });
  });

  it('rechaza si el data.id de la query no es el firmado', async () => {
    await withWebhookServer({ secret: SECRET }, async (port) => {
      const now = Math.floor(Date.now() / 1000);
      const res = await post(port, '/webhooks/mercadopago?data.id=123456', {
        'x-signature': headerFor({ ts: now }),
        'x-request-id': RID,
      });
      expect(res.status).toBe(401);
    });
  });

  it('sin x-request-id responde 400 (no se puede deduplicar)', async () => {
    await withWebhookServer({ secret: SECRET }, async (port) => {
      const now = Math.floor(Date.now() / 1000);
      const res = await post(port, PATH, {
        'x-signature': headerFor({ ts: now, requestId: undefined }),
      });
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false });
    });
  });

  it('sin secreto configurado rechaza todo (falla cerrado)', async () => {
    await withWebhookServer({ secret: undefined }, async (port) => {
      const now = Math.floor(Date.now() / 1000);
      const res = await post(port, PATH, {
        'x-signature': headerFor({ ts: now, secret: '' }),
        'x-request-id': RID,
      });
      expect(res.status).toBe(401);
    });
  });

  // HITO 71: el dedupe es persistente (PostgreSQL), no un Map por proceso.
  it('marca como duplicada una entrega que el almacén ya registró', async () => {
    await withWebhookServer(
      { secret: SECRET },
      async (port) => {
        const now = Math.floor(Date.now() / 1000);
        const res = await post(port, PATH, {
          'x-signature': headerFor({ ts: now }),
          'x-request-id': RID,
        });
        expect(res.status).toBe(200);
        expect(res.json).toEqual({ ok: true, duplicate: true });
      },
      { recordWebhookDelivery: async () => false },
    );
  });

  it('acusa recibo normal cuando el almacén reporta una entrega nueva', async () => {
    await withWebhookServer(
      { secret: SECRET },
      async (port) => {
        const now = Math.floor(Date.now() / 1000);
        const res = await post(port, PATH, {
          'x-signature': headerFor({ ts: now }),
          'x-request-id': RID,
        });
        expect(res.status).toBe(200);
        expect(res.json).toEqual({ ok: true, applied: true });
      },
      { recordWebhookDelivery: async () => true },
    );
  });

  it('responde 503 si no puede registrar la entrega (dedupe no fiable)', async () => {
    await withWebhookServer(
      { secret: SECRET },
      async (port) => {
        const now = Math.floor(Date.now() / 1000);
        const res = await post(port, PATH, {
          'x-signature': headerFor({ ts: now }),
          'x-request-id': RID,
        });
        expect(res.status).toBe(503);
        expect(res.json).toEqual({ ok: false });
      },
      {
        recordWebhookDelivery: async () => {
          throw new Error('db down');
        },
      },
    );
  });
});
