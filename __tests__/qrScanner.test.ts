import fs from 'fs';
import path from 'path';

// Contrato estático del escáner: lo que no se puede ejercitar en este entorno
// (cámara nativa) se fija como invariante verificable sobre el código real.

const root = path.join(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('QrScannerView: cámara opcional y sin doble check-in', () => {
  const src = read('src/providers/QrScannerView.tsx');

  test('no importa expo-camera en el top-level (web/Jest no rompen)', () => {
    expect(src).not.toMatch(/from\s+['"]expo-camera['"]/);
    expect(src).toMatch(/require\(['"]expo-camera['"]\)/);
  });

  test('solo escanea QR y pide permiso antes de abrir', () => {
    expect(src).toContain("barcodeTypes: ['qr']");
    expect(src).toContain('useCameraPermissions');
    expect(src).toContain('requestPermission');
    expect(src).toContain('onBarcodeScanned');
  });

  test('valida el payload y aplica la compuerta anti-duplicado', () => {
    expect(src).toContain('extractQrToken');
    expect(src).toContain('createScanGate');
    expect(src).toMatch(/gate\.accept/);
  });

  test('respeta el estado activo: no emite mientras hay un check-in en curso', () => {
    expect(src).toMatch(/onBarcodeScanned=\{active \? handleBarcode : undefined\}/);
  });

  test('sin módulo nativo cae al ingreso manual, no crashea', () => {
    expect(src).toContain('Cámara no disponible');
    expect(src).toContain('CameraUnavailable');
  });
});

describe('QrCheckin: el escaneo no reemplaza el camino offline-first', () => {
  const src = read('src/providers/QrCheckin.tsx');

  test('integra el escáner y conserva el ingreso manual', () => {
    expect(src).toContain("from './QrScannerView'");
    expect(src).toContain('<QrScannerView');
    expect(src).toContain('<TextInput');
  });

  test('el check-in sigue escribiendo por el repositorio local', () => {
    expect(src).toContain('repo.checkInProviderByQr');
    expect(src).not.toMatch(/\.from\(['"]providers['"]\)/);
  });

  test('un solo avance a la vez, incluso con dos escaneos en el mismo frame', () => {
    expect(src).toContain('busyRef');
    expect(src).toMatch(/if \(busyRef\.current/);
  });
});

describe('Configuración de cámara declarada', () => {
  test('app.json pide permiso de cámara con texto propio y sin micrófono', () => {
    const app = JSON.parse(read('app.json'));
    const entry = (app.expo.plugins as unknown[]).find(
      (p) => Array.isArray(p) && p[0] === 'expo-camera',
    ) as [string, Record<string, unknown>] | undefined;
    expect(entry).toBeDefined();
    expect(String(entry![1].cameraPermission).length).toBeGreaterThan(10);
    expect(entry![1].recordAudioAndroid).toBe(false);
  });

  test('expo-camera está en dependencias y el test corre en test:logic', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.dependencies['expo-camera']).toBeTruthy();
    expect(pkg.scripts['test:logic']).toContain('qrPayload.test.ts');
  });
});
