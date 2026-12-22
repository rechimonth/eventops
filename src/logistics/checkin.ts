// Presentación pura del resultado de un check-in por QR.
// Sin React, sin red y sin WatermelonDB: se testea en CI. El componente
// `QrCheckin` solo cablea; el texto y el tono salen de acá.

export type CheckInOutcome =
  | { ok: true; kind: 'advance' | 'done'; status: string }
  | { ok: false; reason: 'not_found' | 'terminal' | 'unknown'; status?: string };

export type CheckInTone = 'ok' | 'warn' | 'error';

export interface CheckInDisplay {
  tone: CheckInTone;
  text: string;
}

/** El token se recorta; vacío no se busca (evita un "not_found" engañoso). */
export function normalizeQrToken(raw: string): string {
  return raw.trim();
}

export function describeCheckIn(outcome: CheckInOutcome): CheckInDisplay {
  if (outcome.ok) {
    if (outcome.kind === 'done') {
      return { tone: 'ok', text: `✅ Ya estaba en «${outcome.status}»: sin cambios.` };
    }
    return { tone: 'ok', text: `✅ Check-in: ahora «${outcome.status}».` };
  }

  switch (outcome.reason) {
    case 'terminal':
      return {
        tone: 'warn',
        text: `⛔ «${outcome.status}» está fuera de flujo (late/cancelled): requiere acción manual.`,
      };
    case 'unknown':
      return {
        tone: 'error',
        text: `⛔ Estado «${outcome.status ?? '?'}» no reconocido: no se modificó.`,
      };
    default:
      return { tone: 'error', text: '❌ No hay proveedor con ese QR en este evento.' };
  }
}
