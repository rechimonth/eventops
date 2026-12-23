import { isValidInviteSlug } from './inviteSlug';

export type PublicRsvpStatus = 'confirmed' | 'declined';

export interface PublicRsvpInput {
  slug: string;
  status: PublicRsvpStatus;
  dietary?: string;
}

export type PublicInvitationStatus = 'pending' | PublicRsvpStatus;

export interface PublicInvitation {
  guestName: string;
  eventName: string;
  eventDate: string;
  venue: string | null;
  tableId: string | null;
  rsvpStatus: PublicInvitationStatus;
}

export type PublicRsvpErrorCode =
  | 'not_configured'
  | 'invalid_link'
  | 'invalid_input'
  | 'not_found'
  | 'rate_limited'
  | 'temporarily_unavailable'
  | 'network_error';

export class PublicRsvpError extends Error {
  constructor(
    public readonly code: PublicRsvpErrorCode,
    message: string,
    public readonly retryAfterSeconds?: number,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = 'PublicRsvpError';
  }
}

function normalizeBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PublicRsvpError('not_configured', 'La URL del backend no es válida.');
  }

  const localDevelopmentHost = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  const secure = parsed.protocol === 'https:';
  if (!secure && !(parsed.protocol === 'http:' && localDevelopmentHost && process.env.NODE_ENV !== 'production')) {
    throw new PublicRsvpError('not_configured', 'El backend público debe usar HTTPS.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new PublicRsvpError('not_configured', 'La URL del backend contiene componentes no permitidos.');
  }

  return parsed.toString().replace(/\/+$/, '');
}

export function getPublicBackendUrl(configured?: string): string {
  const raw = configured ?? process.env.EXPO_PUBLIC_BACKEND_URL ?? process.env.EXPO_PUBLIC_AI_API ?? '';
  if (!raw.trim()) {
    throw new PublicRsvpError('not_configured', 'El servicio de confirmaciones todavía no está configurado.');
  }
  return normalizeBaseUrl(raw.trim());
}

export function buildPublicRsvpUrl(slug: string, baseUrl?: string): string {
  if (!isValidInviteSlug(slug)) {
    throw new PublicRsvpError('invalid_link', 'El enlace de invitación no es válido.');
  }
  const raw = baseUrl ?? process.env.EXPO_PUBLIC_RSVP_BASE_URL ?? '';
  if (!raw.trim()) {
    throw new PublicRsvpError('not_configured', 'Falta configurar la URL pública de invitaciones.');
  }

  let base: URL;
  try {
    base = new URL(raw.trim());
  } catch {
    throw new PublicRsvpError('not_configured', 'La URL pública de invitaciones no es válida.');
  }
  const localDevelopmentHost = ['localhost', '127.0.0.1', '::1'].includes(base.hostname);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && localDevelopmentHost && process.env.NODE_ENV !== 'production')) {
    throw new PublicRsvpError('not_configured', 'Los enlaces públicos deben usar HTTPS.');
  }
  if (base.username || base.password || base.search || base.hash) {
    throw new PublicRsvpError('not_configured', 'La URL pública de invitaciones no es válida.');
  }

  const pathname = base.pathname.replace(/\/+$/, '');
  base.pathname = `${pathname}/${encodeURIComponent(slug)}`;
  return base.toString();
}

function parsePublicInvitation(value: unknown): PublicInvitation {
  if (!value || typeof value !== 'object') {
    throw new PublicRsvpError('temporarily_unavailable', 'No pudimos cargar los datos de esta invitación.');
  }
  const row = value as Record<string, unknown>;
  const validStatus = row.rsvpStatus === 'pending' || row.rsvpStatus === 'confirmed' || row.rsvpStatus === 'declined';
  if (
    typeof row.guestName !== 'string' || !row.guestName.trim() ||
    typeof row.eventName !== 'string' || !row.eventName.trim() ||
    typeof row.eventDate !== 'string' || !Number.isFinite(Date.parse(row.eventDate)) ||
    (row.venue !== null && typeof row.venue !== 'string') ||
    (row.tableId !== null && typeof row.tableId !== 'string') ||
    !validStatus
  ) {
    throw new PublicRsvpError('temporarily_unavailable', 'Los datos de esta invitación no tienen un formato válido.');
  }

  return {
    guestName: row.guestName,
    eventName: row.eventName,
    eventDate: row.eventDate,
    venue: row.venue as string | null,
    tableId: row.tableId as string | null,
    rsvpStatus: row.rsvpStatus as PublicInvitationStatus,
  };
}

export async function fetchPublicInvitation(
  slug: string,
  options: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<PublicInvitation> {
  if (!isValidInviteSlug(slug)) {
    throw new PublicRsvpError('invalid_link', 'El enlace de invitación no es válido.');
  }

  const baseUrl = getPublicBackendUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);

  try {
    const response = await fetchImpl(`${baseUrl}/rsvp/${encodeURIComponent(slug)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    let payload: Record<string, unknown> = {};
    try {
      payload = await response.json() as Record<string, unknown>;
    } catch {
      payload = {};
    }

    const requestId = typeof payload.requestId === 'string' ? payload.requestId : undefined;
    if (response.status === 404) {
      throw new PublicRsvpError('not_found', 'Esta invitación ya no está disponible.', undefined, requestId);
    }
    if (response.status === 429) {
      const retry = Number(response.headers.get('retry-after'));
      throw new PublicRsvpError(
        'rate_limited',
        'Recibimos demasiadas consultas. Esperá un momento y volvé a intentar.',
        Number.isFinite(retry) && retry > 0 ? retry : undefined,
        requestId,
      );
    }
    if (response.status === 400) {
      throw new PublicRsvpError('invalid_link', 'El enlace de invitación no es válido.', undefined, requestId);
    }
    if (response.status === 502 || response.status === 503 || !response.ok) {
      throw new PublicRsvpError('temporarily_unavailable', 'No pudimos cargar la invitación. Volvé a intentarlo.', undefined, requestId);
    }
    if (payload.ok !== true) {
      throw new PublicRsvpError('temporarily_unavailable', 'No pudimos cargar los datos de esta invitación.', undefined, requestId);
    }

    return parsePublicInvitation(payload.invitation);
  } catch (error) {
    if (error instanceof PublicRsvpError) throw error;
    if (controller.signal.aborted) {
      throw new PublicRsvpError('network_error', 'La carga tardó demasiado. Revisá tu conexión y volvé a intentar.');
    }
    throw new PublicRsvpError('network_error', 'No pudimos conectar con el servicio de invitaciones. Revisá tu conexión.');
  } finally {
    clearTimeout(timer);
  }
}

export async function submitPublicRsvp(
  input: PublicRsvpInput,
  options: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<void> {
  if (!isValidInviteSlug(input.slug)) {
    throw new PublicRsvpError('invalid_link', 'El enlace de invitación no es válido.');
  }
  if (input.status !== 'confirmed' && input.status !== 'declined') {
    throw new PublicRsvpError('invalid_input', 'Elegí si vas a asistir o no.');
  }

  const dietary = input.dietary?.trim() ?? '';
  if (dietary.length > 200) {
    throw new PublicRsvpError('invalid_input', 'La nota de alimentación no puede superar 200 caracteres.');
  }

  const baseUrl = getPublicBackendUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 10000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(`${baseUrl}/rsvp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        slug: input.slug,
        status: input.status,
        dietary: dietary || undefined,
      }),
      signal: controller.signal,
    });

    let payload: Record<string, unknown> = {};
    try {
      payload = await response.json() as Record<string, unknown>;
    } catch {
      payload = {};
    }

    const requestId = typeof payload.requestId === 'string' ? payload.requestId : undefined;
    if (response.ok && payload.ok === true) return;

    if (response.status === 404) {
      throw new PublicRsvpError('not_found', 'Esta invitación ya no está disponible.', undefined, requestId);
    }
    if (response.status === 429) {
      const retry = Number(response.headers.get('retry-after'));
      throw new PublicRsvpError(
        'rate_limited',
        'Recibimos demasiados intentos. Esperá un momento y volvé a probar.',
        Number.isFinite(retry) && retry > 0 ? retry : undefined,
        requestId,
      );
    }
    if (response.status === 400) {
      throw new PublicRsvpError('invalid_input', 'Revisá los datos de tu respuesta e intentá nuevamente.', undefined, requestId);
    }
    if (response.status === 503 || response.status === 502) {
      throw new PublicRsvpError('temporarily_unavailable', 'El servicio está temporalmente fuera de línea. Tu respuesta no se confirmó.', undefined, requestId);
    }
    throw new PublicRsvpError('network_error', 'No pudimos registrar tu respuesta. Volvé a intentarlo.', undefined, requestId);
  } catch (error) {
    if (error instanceof PublicRsvpError) throw error;
    if (controller.signal.aborted) {
      throw new PublicRsvpError('network_error', 'La solicitud tardó demasiado. Revisá tu conexión y volvé a intentar.');
    }
    throw new PublicRsvpError('network_error', 'No pudimos conectar con el servicio de invitaciones. Revisá tu conexión.');
  } finally {
    clearTimeout(timer);
  }
}
