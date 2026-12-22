// HITO 38: presentación de las respuestas de `/ai/*`.
//
// `useAIAgents` y `lib/aiClient` ya devuelven un resultado tipado
// (`AiResult<T>` = éxito con `source: 'server' | 'mock'` o error con `code`).
// Acá se traduce ese resultado a un modelo de vista puro y testeable, para que
// la UI nunca tenga que interpretar códigos HTTP ni adivinar si el dato es real
// o de demo. Sin React ni red: se testea en CI.

import type { AiErrorCode, AiResult } from '../lib/aiClient';

export type AiTone = 'ok' | 'mock' | 'error';
export type AiBadge = 'IA' | 'DEMO' | 'ERROR';

export interface AiDisplay {
  tone: AiTone;
  badge: AiBadge;
  title: string;
  lines: string[];
}

// Mensajes accionables por código de fallo. El cliente ya trae un `message`,
// pero acá se normaliza para que la UI muestre siempre algo claro y en español.
export const AI_ERROR_TEXT: Record<AiErrorCode, string> = {
  no_backend: 'El backend de IA no está configurado (falta EXPO_PUBLIC_AI_API).',
  no_session: 'Iniciá sesión para usar la IA.',
  unauthorized: 'Tu sesión venció; volvé a iniciar sesión.',
  forbidden: 'No tenés permiso para esta operación.',
  rate_limited: 'Demasiadas solicitudes; esperá un minuto y reintentá.',
  server: 'El servicio de IA no está disponible en este momento.',
  client: 'El backend rechazó la solicitud.',
  network: 'Sin conexión con el backend de IA.',
  timeout: 'La IA tardó demasiado en responder.',
  bad_response: 'Respuesta inválida del backend de IA.',
};

function errorDisplay(title: string, error: Extract<AiResult<unknown>, { ok: false }>): AiDisplay {
  const text = AI_ERROR_TEXT[error.code] ?? error.message;
  return { tone: 'error', badge: 'ERROR', title, lines: [text] };
}

function successDisplay(title: string, lines: string[], mock: boolean): AiDisplay {
  return { tone: mock ? 'mock' : 'ok', badge: mock ? 'DEMO' : 'IA', title, lines };
}

function toLines(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  if (typeof raw === 'string') {
    return raw
      .split(/\r?\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function boundaryDisplay(
  result: AiResult<{ options?: string | string[] }>,
): AiDisplay {
  const title = 'Respuestas para poner límites';
  if (!result.ok) return errorDisplay(title, result);
  const lines = toLines(result.data?.options);
  if (lines.length === 0) lines.push('La IA no devolvió opciones.');
  return successDisplay(title, lines, result.source === 'mock');
}

export function scraperDisplay(
  result: AiResult<{ query?: string; hint?: string; avgRange?: string; provisional?: boolean }>,
): AiDisplay {
  const title = 'Precios de referencia';
  if (!result.ok) return errorDisplay(title, result);
  const data = result.data ?? {};
  const lines: string[] = [];
  if (data.avgRange) lines.push(`Rango estimado: ${data.avgRange}`);
  if (data.hint) lines.push(data.hint);
  if (lines.length === 0) lines.push('Sin datos de referencia para esa búsqueda.');
  if (data.provisional) lines.push('Datos provisionales: confirmá con proveedores.');
  return successDisplay(title, lines, result.source === 'mock');
}

export function rsvpChaseDisplay(
  result: AiResult<{
    eventId?: string;
    pending?: number;
    sent?: number;
    chased?: number;
    note?: string;
  }>,
): AiDisplay {
  const title = 'Seguimiento de RSVP';
  if (!result.ok) return errorDisplay(title, result);
  const data = result.data ?? {};
  const lines: string[] = [];
  if (typeof data.pending === 'number') lines.push(`Pendientes: ${data.pending}`);
  const sent = typeof data.chased === 'number' ? data.chased : data.sent;
  if (typeof sent === 'number') lines.push(`Recordatorios enviados: ${sent}`);
  if (data.note) lines.push(data.note);
  if (lines.length === 0) lines.push('Sin datos de seguimiento.');
  return successDisplay(title, lines, result.source === 'mock');
}
