import fs from 'fs';
import path from 'path';
import { describeCheckIn, normalizeQrToken } from '../src/logistics/checkin';

describe('check-in por QR: presentación pura', () => {
  test('un avance muestra el estado nuevo en tono ok', () => {
    const d = describeCheckIn({ ok: true, kind: 'advance', status: 'confirmed' });
    expect(d.tone).toBe('ok');
    expect(d.text).toContain('confirmed');
  });

  test('done es ok y dice que no hubo cambios', () => {
    const d = describeCheckIn({ ok: true, kind: 'done', status: 'done' });
    expect(d.tone).toBe('ok');
    expect(d.text.toLowerCase()).toContain('sin cambios');
  });

  test('late/cancelled se reporta como terminal (warn), no como avance', () => {
    for (const status of ['late', 'cancelled']) {
      const d = describeCheckIn({ ok: false, reason: 'terminal', status });
      expect(d.tone).toBe('warn');
      expect(d.text).toContain(status);
      expect(d.text.toLowerCase()).toContain('manual');
    }
  });

  test('un estado desconocido es error y dice que no se modificó', () => {
    const d = describeCheckIn({ ok: false, reason: 'unknown', status: 'zzz' });
    expect(d.tone).toBe('error');
    expect(d.text).toContain('zzz');
    expect(d.text.toLowerCase()).toContain('no se modificó');
  });

  test('token inexistente es error y menciona el evento', () => {
    const d = describeCheckIn({ ok: false, reason: 'not_found' });
    expect(d.tone).toBe('error');
    expect(d.text.toLowerCase()).toContain('evento');
  });

  test('cada resultado produce un texto no vacío', () => {
    const outcomes = [
      { ok: true as const, kind: 'advance' as const, status: 'live' },
      { ok: true as const, kind: 'done' as const, status: 'done' },
      { ok: false as const, reason: 'terminal' as const, status: 'late' },
      { ok: false as const, reason: 'unknown' as const, status: 'x' },
      { ok: false as const, reason: 'not_found' as const },
    ];
    for (const outcome of outcomes) {
      expect(describeCheckIn(outcome).text.trim().length).toBeGreaterThan(0);
    }
  });

  test('normalizeQrToken recorta y no inventa un token vacío', () => {
    expect(normalizeQrToken('  QR-1  ')).toBe('QR-1');
    expect(normalizeQrToken('   ')).toBe('');
  });
});

describe('check-in por QR: contrato de cableado', () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

  test('QrCheckin escribe por el repositorio local, nunca directo a Supabase', () => {
    const src = read('src/providers/QrCheckin.tsx');
    expect(src).toContain('checkInProviderByQr');
    // El bypass anterior (select/update sobre `providers` en Supabase) no puede volver.
    expect(src).not.toMatch(/supabase\s*\.\s*from\(/);
  });

  test('el dashboard live monta el check-in con el evento real', () => {
    const src = read('app/(organizer)/dashboard.tsx');
    expect(src).toMatch(/<QrCheckin[^>]*eventId=\{eventId\}/);
  });
});
