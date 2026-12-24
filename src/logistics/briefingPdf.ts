import { buildBriefing, Briefing } from '../logistics/briefing';
import { escapeHtml } from '../invites/landing';

// Escapar todo texto del proveedor/evento antes de construir el documento:
// expo-print interpreta HTML; los datos del formulario nunca son markup.
export function buildBriefingPdfHtml(b: Briefing): string {
  const { text, link } = buildBriefing(b);
  return `<html><body style="font-family:monospace;padding:24px">
<h1>Briefing proveedor — ${escapeHtml(b.event)}</h1>
<pre>${escapeHtml(text)}</pre><p>Link: ${escapeHtml(link)}</p></body></html>`;
}

// Briefing PDF desde la app (Cotizador Inverso) para enviar masivamente.
export async function printBriefingPDF(b: Briefing) {
  const Print = await import('expo-print');
  const { uri } = await Print.printToFileAsync({ html: buildBriefingPdfHtml(b) });
  return uri;
}
