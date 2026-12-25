// HITO 63: presentación de la pantalla pública de RSVP.
//
// `rsvpClient` ya devuelve un resultado tipado (`RsvpResult<T>`). Acá se traduce
// a un modelo de vista puro (títulos, líneas, etiquetas) para que la pantalla no
// interprete códigos HTTP ni tenga que decidir si puede responder. Sin React ni
// red: se testea en CI.

import {
  RSVP_ERROR_TEXT,
  type Invitation,
  type RsvpAnswer,
  type RsvpError,
  type RsvpErrorCode,
  type RsvpResult,
  type RsvpStatus,
} from '../lib/rsvpClient';

export { RSVP_ERROR_TEXT };

export type RsvpTone = 'ok' | 'error';

export const STATUS_LABEL: Record<RsvpStatus, string> = {
  pending: 'Pendiente de confirmar',
  confirmed: 'Asistencia confirmada',
  declined: 'No va a asistir',
};

export const ANSWER_LABEL: Record<RsvpAnswer, string> = {
  confirmed: 'Voy a asistir',
  declined: 'No voy a poder',
};

export interface InvitationDisplay {
  tone: RsvpTone;
  title: string;
  lines: string[];
}

export interface RsvpOutcomeDisplay {
  tone: RsvpTone;
  message: string;
}

const INVITATION_TITLE = 'Tu invitación';

function errorDisplay(error: RsvpError): InvitationDisplay {
  return { tone: 'error', title: INVITATION_TITLE, lines: [RSVP_ERROR_TEXT[error.code]] };
}

/**
 * Fecha legible en es-AR con la zona del evento. Si el runtime no trae `Intl`
 * completo (Hermes sin datos de zona), cae al ISO recortado en vez de romper o
 * mostrar "Invalid Date".
 */
export function formatEventDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat('es-AR', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: 'America/Argentina/Buenos_Aires',
    }).format(new Date(ms));
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

export function invitationDisplay(
  result: RsvpResult<Invitation>,
): InvitationDisplay & { invitation?: Invitation } {
  if (!result.ok) return errorDisplay(result);

  const invitation = result.data;
  const lines = [invitation.guestName, invitation.eventName, formatEventDate(invitation.eventDate)];
  if (invitation.venue) lines.push(invitation.venue);
  if (invitation.tableId) lines.push(`Mesa ${invitation.tableId}`);
  // Una dieta ya guardada se muestra solo como confirmación, nunca como si la
  // hubiéramos inventado nosotros: la lista blanca de la RPC no la devuelve.
  lines.push(STATUS_LABEL[invitation.rsvpStatus]);

  return { tone: 'ok', title: INVITATION_TITLE, lines, invitation };
}

export function outcomeDisplay(
  result: RsvpResult<{ status: RsvpAnswer }>,
): RsvpOutcomeDisplay {
  if (!result.ok) return { tone: 'error', message: RSVP_ERROR_TEXT[result.code] };
  return { tone: 'ok', message: `¡Gracias! Registramos: ${ANSWER_LABEL[result.data.status]}.` };
}

export type { Invitation, RsvpAnswer, RsvpErrorCode, RsvpResult, RsvpStatus };
