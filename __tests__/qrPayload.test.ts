import { createScanGate, extractQrToken, isPlausibleQrToken } from '../src/logistics/qrPayload';

describe('extractQrToken: formatos de QR', () => {
  test('acepta el token pelado por defecto (QR-<uuid>)', () => {
    expect(extractQrToken('QR-1b4e28ba-2fa1-4b6f-9b2e-2f5d3c1a9e77')).toBe(
      'QR-1b4e28ba-2fa1-4b6f-9b2e-2f5d3c1a9e77',
    );
  });

  test('recorta espacios y saltos de línea alrededor', () => {
    expect(extractQrToken('  QR-abc \n')).toBe('QR-abc');
  });

  test('deep link eventops://checkin/<token>', () => {
    expect(extractQrToken('eventops://checkin/QR-abc')).toBe('QR-abc');
  });

  test('deep link con query ?token=', () => {
    expect(extractQrToken('eventops://checkin?token=QR-abc')).toBe('QR-abc');
  });

  test('URL https con /checkin/<token>', () => {
    expect(extractQrToken('https://eventops.app/checkin/QR-abc')).toBe('QR-abc');
  });

  test('URL con query ?qr= y valor percent-encoded', () => {
    expect(extractQrToken('https://x.app/p?qr=QR%2Dabc')).toBe('QR-abc');
  });

  test('JSON {token} y {qr_token}', () => {
    expect(extractQrToken('{"token":"QR-abc"}')).toBe('QR-abc');
    expect(extractQrToken('{"qr_token":"QR-xyz"}')).toBe('QR-xyz');
  });

  test('JSON anidado como string', () => {
    expect(extractQrToken('{"token":"{\\"token\\":\\"QR-nested\\"}"}')).toBe('QR-nested');
  });

  test('rechaza vacío, basura y JSON roto', () => {
    for (const raw of ['', '   ', '{roto', '{"foo":1}', 'no vale', 'a'.repeat(129)]) {
      expect(extractQrToken(raw)).toBeNull();
    }
  });

  test('rechaza payloads gigantes antes de parsear', () => {
    expect(extractQrToken(`QR-abc${'x'.repeat(600)}`)).toBeNull();
  });

  test('rechaza una URL sin token reconocible', () => {
    expect(extractQrToken('https://eventops.app/')).toBeNull();
    expect(extractQrToken('https://eventops.app/otra/QR-abc')).toBeNull();
  });

  test('no acepta tokens con espacios ni controles', () => {
    expect(isPlausibleQrToken('QR abc')).toBe(false);
    expect(isPlausibleQrToken('QR\u0000abc')).toBe(false);
    expect(extractQrToken('QR abc')).toBeNull();
  });
});

describe('createScanGate: anti doble lectura', () => {
  test('acepta el primer valor y rechaza el mismo dentro del cooldown', () => {
    let t = 1000;
    const gate = createScanGate({ cooldownMs: 1500, now: () => t });
    expect(gate.accept('QR-abc')).toBe(true);
    t += 500;
    expect(gate.accept('QR-abc')).toBe(false);
  });

  test('vuelve a aceptar el mismo valor pasado el cooldown', () => {
    let t = 0;
    const gate = createScanGate({ cooldownMs: 1000, now: () => t });
    expect(gate.accept('QR-abc')).toBe(true);
    t += 1001;
    expect(gate.accept('QR-abc')).toBe(true);
  });

  test('un token distinto pasa de inmediato (el operario escanea el siguiente)', () => {
    let t = 0;
    const gate = createScanGate({ cooldownMs: 5000, now: () => t });
    expect(gate.accept('QR-abc')).toBe(true);
    t += 10;
    expect(gate.accept('QR-def')).toBe(true);
  });

  test('reset limpia el estado', () => {
    let t = 0;
    const gate = createScanGate({ cooldownMs: 5000, now: () => t });
    expect(gate.accept('QR-abc')).toBe(true);
    gate.reset();
    expect(gate.accept('QR-abc')).toBe(true);
  });
});
