import fs from 'fs';
import path from 'path';
import {
  AI_ERROR_TEXT,
  boundaryDisplay,
  rsvpChaseDisplay,
  scraperDisplay,
} from '../src/live/aiPanel';
import type { AiError, AiErrorCode, AiSuccess } from '../src/lib/aiClient';

const ok = <T>(data: T, source: 'server' | 'mock' = 'server'): AiSuccess<T> => ({
  ok: true,
  data,
  source,
});

const err = (code: AiErrorCode, message = 'x'): AiError => ({
  ok: false,
  code,
  message,
});

describe('boundaryDisplay', () => {
  test('éxito de servidor con opciones en array: badge IA y una línea por opción', () => {
    const d = boundaryDisplay(ok({ options: ['Firme A', 'Cálida B', 'Neutra C'] }));
    expect(d.tone).toBe('ok');
    expect(d.badge).toBe('IA');
    expect(d.lines).toEqual(['Firme A', 'Cálida B', 'Neutra C']);
  });

  test('éxito con texto multilínea se separa en líneas', () => {
    const d = boundaryDisplay(ok({ options: 'Opción 1\n\nOpción 2\n  Opción 3  ' }));
    expect(d.lines).toEqual(['Opción 1', 'Opción 2', 'Opción 3']);
  });

  test('respuesta mock se marca DEMO (nunca se disfraza de real)', () => {
    const d = boundaryDisplay(ok({ options: ['x'] }, 'mock'));
    expect(d.tone).toBe('mock');
    expect(d.badge).toBe('DEMO');
  });

  test('sin opciones cae a un texto explícito', () => {
    const d = boundaryDisplay(ok({ options: '' }));
    expect(d.lines).toEqual(['La IA no devolvió opciones.']);
  });

  test('error usa el texto humano del código', () => {
    const d = boundaryDisplay(err('forbidden'));
    expect(d.tone).toBe('error');
    expect(d.badge).toBe('ERROR');
    expect(d.lines).toEqual([AI_ERROR_TEXT.forbidden]);
  });
});

describe('scraperDisplay', () => {
  test('éxito incluye rango, pista y aviso provisional', () => {
    const d = scraperDisplay(
      ok({ query: 'foto', avgRange: 'USD 400-1200', hint: 'Zankyou', provisional: true }),
    );
    expect(d.tone).toBe('ok');
    expect(d.lines).toEqual([
      'Rango estimado: USD 400-1200',
      'Zankyou',
      'Datos provisionales: confirmá con proveedores.',
    ]);
  });

  test('sin datos cae a un texto explícito', () => {
    const d = scraperDisplay(ok({ query: 'x' }));
    expect(d.lines).toEqual(['Sin datos de referencia para esa búsqueda.']);
  });

  test('mock se marca DEMO', () => {
    const d = scraperDisplay(ok({ query: 'x', avgRange: 'USD 1-2' }, 'mock'));
    expect(d.badge).toBe('DEMO');
    expect(d.tone).toBe('mock');
  });

  test('error de red usa el texto humano', () => {
    const d = scraperDisplay(err('network'));
    expect(d.tone).toBe('error');
    expect(d.lines).toEqual([AI_ERROR_TEXT.network]);
  });
});

describe('rsvpChaseDisplay', () => {
  test('éxito reporta pendientes y enviados', () => {
    const d = rsvpChaseDisplay(ok({ eventId: 'e', pending: 7, sent: 0 }));
    expect(d.tone).toBe('ok');
    expect(d.lines).toEqual(['Pendientes: 7', 'Recordatorios enviados: 0']);
  });

  test('chased gana sobre sent', () => {
    const d = rsvpChaseDisplay(ok({ eventId: 'e', pending: 3, chased: 9, sent: 0 }));
    expect(d.lines).toEqual(['Pendientes: 3', 'Recordatorios enviados: 9']);
  });

  test('sin datos cae a un texto explícito', () => {
    const d = rsvpChaseDisplay(ok({ eventId: 'e' }));
    expect(d.lines).toEqual(['Sin datos de seguimiento.']);
  });

  test('error rate_limited usa el texto humano', () => {
    const d = rsvpChaseDisplay(err('rate_limited'));
    expect(d.tone).toBe('error');
    expect(d.lines).toEqual([AI_ERROR_TEXT.rate_limited]);
  });
});

test('AI_ERROR_TEXT cubre todos los códigos con texto no vacío', () => {
  const codes: AiErrorCode[] = [
    'no_backend',
    'no_session',
    'unauthorized',
    'forbidden',
    'rate_limited',
    'server',
    'client',
    'network',
    'timeout',
    'bad_response',
  ];
  for (const code of codes) {
    expect(typeof AI_ERROR_TEXT[code]).toBe('string');
    expect(AI_ERROR_TEXT[code].length).toBeGreaterThan(0);
  }
});

describe('cableado en la UI', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  test('LiveAIPanel usa useAIAgents con las tres acciones', () => {
    const src = read('src/live/LiveAIPanel.tsx');
    expect(src).toMatch(/useAIAgents/);
    expect(src).toMatch(/\.boundary\(/);
    expect(src).toMatch(/\.scraper\(/);
    expect(src).toMatch(/\.rsvpChase\(/);
  });

  test('el dashboard renderiza LiveAIPanel', () => {
    const src = read('app/(organizer)/dashboard.tsx');
    expect(src).toMatch(/import \{ LiveAIPanel \}/);
    expect(src).toMatch(/<LiveAIPanel/);
  });
});
