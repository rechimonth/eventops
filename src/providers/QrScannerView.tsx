import React, { useEffect, useMemo } from 'react';
import { Button, Text, View } from 'react-native';
import { createScanGate, extractQrToken } from '../logistics/qrPayload';

// Cámara para el check-in de proveedores. El módulo nativo se carga con
// `require` perezoso: en web, en Jest o en un build sin expo-camera compilado
// la pantalla cae al ingreso manual en vez de romper el bundle.

interface CameraPermission {
  granted: boolean;
  canAskAgain: boolean;
}

interface CameraApi {
  CameraView: React.ComponentType<{
    facing?: 'back' | 'front';
    style?: unknown;
    barcodeScannerSettings?: { barcodeTypes: string[] };
    onBarcodeScanned?: (event: { data: string }) => void;
  }>;
  useCameraPermissions: () => [CameraPermission | null, () => Promise<unknown>];
}

function loadCamera(): CameraApi | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('expo-camera') as CameraApi;
  } catch {
    return null;
  }
}

export interface QrScannerViewProps {
  onScan: (token: string) => void;
  onClose?: () => void;
  /** Mientras hay un check-in en curso la cámara deja de emitir. */
  active?: boolean;
}

export function QrScannerView({ onScan, onClose, active = true }: QrScannerViewProps) {
  const api = loadCamera();
  if (!api) return <CameraUnavailable onClose={onClose} />;
  return <CameraScanner api={api} onScan={onScan} onClose={onClose} active={active} />;
}

function CameraUnavailable({ onClose }: { onClose?: () => void }) {
  return (
    <View style={{ paddingVertical: 8 }}>
      <Text style={{ color: '#F0B429' }}>
        Cámara no disponible en este build. Usá el token manual.
      </Text>
      {onClose ? <Button title="Cerrar" onPress={onClose} /> : null}
    </View>
  );
}

function CameraScanner({
  api,
  onScan,
  onClose,
  active,
}: QrScannerViewProps & { api: CameraApi }) {
  const gate = useMemo(() => createScanGate(), []);
  const [permission, requestPermission] = api.useCameraPermissions();
  const CameraView = api.CameraView;

  const canAskAgain = permission?.canAskAgain ?? false;
  const granted = permission?.granted ?? false;

  useEffect(() => {
    if (!granted && canAskAgain) void requestPermission();
  }, [granted, canAskAgain, requestPermission]);

  const handleBarcode = ({ data }: { data: string }) => {
    const token = extractQrToken(data);
    if (!token || !gate.accept(token)) return;
    onScan(token);
  };

  if (!permission) {
    return <Text style={{ color: '#9AA4B2' }}>Pidiendo permiso de cámara…</Text>;
  }

  if (!permission.granted) {
    return (
      <View style={{ paddingVertical: 8 }}>
        <Text style={{ color: '#FF6B6B' }}>Sin permiso de cámara.</Text>
        <Button title="Dar permiso" onPress={() => void requestPermission()} />
        {onClose ? <Button title="Cerrar" onPress={onClose} /> : null}
      </View>
    );
  }

  return (
    <View style={{ paddingVertical: 8 }}>
      <CameraView
        facing="back"
        style={{ height: 260, borderRadius: 8, overflow: 'hidden' }}
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={active ? handleBarcode : undefined}
      />
      <Text style={{ color: '#9AA4B2', marginTop: 6 }}>
        Apuntá al QR del proveedor. El ingreso manual sigue disponible.
      </Text>
      {onClose ? <Button title="Cerrar cámara" onPress={onClose} /> : null}
    </View>
  );
}
