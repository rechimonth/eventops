import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Button,
  Platform,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import * as FileSystem from 'expo-file-system';
import { isMockMode } from '../src/lib/env';
import { createLocalBackup, restoreLocalBackup } from '../src/db/localBackup';
import { exportFieldEncryptionRecoveryCode } from '../src/db/keyStore';

interface BackupFileEntry {
  uri: string;
  name: string;
}

function displayName(uri: string): string {
  const finalSegment = uri.split('/').pop() ?? uri;
  try {
    return decodeURIComponent(finalSegment).split('/').pop() ?? finalSegment;
  } catch {
    return finalSegment;
  }
}

export default function LocalBackupScreen() {
  const router = useRouter();
  const [directoryUri, setDirectoryUri] = useState<string | null>(null);
  const [files, setFiles] = useState<BackupFileEntry[]>([]);
  const [selectedUri, setSelectedUri] = useState<string | null>(null);
  const [selectedContents, setSelectedContents] = useState<string | null>(null);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [exportedRecoveryCode, setExportedRecoveryCode] = useState<string | null>(null);
  const [recoveryCodeConfirmed, setRecoveryCodeConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const supported = Platform.OS === 'android' && !isMockMode();
  const selectedName = useMemo(
    () => files.find((item) => item.uri === selectedUri)?.name ?? '',
    [files, selectedUri],
  );

  const refreshFiles = async (uri = directoryUri) => {
    if (!uri) {
      setFiles([]);
      return;
    }
    const entries = await FileSystem.StorageAccessFramework.readDirectoryAsync(uri);
    const found = entries
      .map((entry) => ({ uri: entry, name: displayName(entry) }))
      .filter((entry) => /\.eobak(?:\.json)?$/i.test(entry.name))
      .sort((a, b) => b.name.localeCompare(a.name));
    setFiles(found);
  };

  const chooseFolder = async () => {
    setError(null);
    setMessage(null);
    try {
      const permission = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync(
        directoryUri ?? undefined,
      );
      if (!permission.granted || !permission.directoryUri) return;
      setDirectoryUri(permission.directoryUri);
      setSelectedUri(null);
      setSelectedContents(null);
      setRecoveryCode('');
      await refreshFiles(permission.directoryUri);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const showRecoveryCode = async () => {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const code = await exportFieldEncryptionRecoveryCode();
      setExportedRecoveryCode(code);
      setRecoveryCodeConfirmed(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const createBackup = async () => {
    setError(null);
    setMessage(null);
    if (!recoveryCodeConfirmed) {
      setError('Antes de crear el backup, exportá y guardá el código de recuperación fuera del dispositivo, o confirmá que ya lo tenés guardado.');
      return;
    }
    if (!directoryUri) {
      setError('Primero elegí una carpeta de destino.');
      return;
    }
    setBusy(true);
    try {
      const backup = await createLocalBackup();
      const fileUri = await FileSystem.StorageAccessFramework.createFileAsync(
        directoryUri,
        backup.fileName,
        'application/vnd.eventops.backup+json',
      );
      await FileSystem.writeAsStringAsync(fileUri, backup.fileContents, {
        encoding: FileSystem.EncodingType.UTF8,
      });
      setMessage(
        'Backup creado: ' + backup.fileName +
        '. Registros: ' + backup.counts.records +
        ', eliminados pendientes de sincronizar: ' + backup.counts.tombstones +
        ', colas/cachés: ' + backup.counts.asyncStorageKeys + '.',
      );
      await refreshFiles();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const selectBackup = async (entry: BackupFileEntry) => {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const contents = await FileSystem.readAsStringAsync(entry.uri, {
        encoding: FileSystem.EncodingType.UTF8,
      });
      setSelectedUri(entry.uri);
      setSelectedContents(contents);
      setRecoveryCode('');
    } catch (cause) {
      setSelectedUri(null);
      setSelectedContents(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const performRestore = async () => {
    if (!selectedContents || !recoveryCode.trim()) return;
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const restored = await restoreLocalBackup(selectedContents, recoveryCode.trim());
      setRecoveryCode('');
      setSelectedContents(null);
      setMessage(
        'Restauración validada. Registros: ' + restored.counts.records +
        ', tombstones: ' + restored.counts.tombstones +
        ', colas/cachés: ' + restored.counts.asyncStorageKeys + '.',
      );
      Alert.alert(
        'Restauración completada',
        'Los datos locales se restauraron. EventOps volverá a cargar el panel y sincronizará los cambios posteriores al cursor guardado.',
        [{ text: 'Continuar', onPress: () => router.replace('/(organizer)/dashboard' as any) }],
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const confirmRestore = () => {
    if (!selectedContents || !recoveryCode.trim() || busy) return;
    Alert.alert(
      'Reemplazar datos locales',
      'Se reemplazarán los eventos, invitados, proveedores, presupuesto, cronograma, auditoría, colas offline y cachés de este dispositivo. No se modifica Supabase. Conservá el backup original hasta comprobar que todo se abrió correctamente.',
      [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Verificar y restaurar', style: 'destructive', onPress: () => void performRestore() },
      ],
    );
  };

  useEffect(() => {
    if (!directoryUri) return;
    void refreshFiles().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [directoryUri]);

  return (
    <ScrollView contentContainerStyle={{ padding: 18, gap: 12 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700', fontSize: 18 }}>
        BACKUP Y RESTAURACIÓN LOCAL
      </Text>
      <Text style={{ fontFamily: 'monospace' }}>
        El backup es una copia lógica cifrada de SQLite/WatermelonDB, estados de sincronización,
        tombstones, cursor, colas offline y caché de colaboradores. No incluye tokens de sesión ni
        se comunica con Supabase para restaurar.
      </Text>
      <Text style={{ fontFamily: 'monospace' }}>
        Guardá el código de recuperación por separado, en un gestor de contraseñas o soporte seguro.
        El archivo por sí solo no permite descifrar los datos.
      </Text>

      {!supported ? (
        <Text style={{ color: '#FF6B6B', fontFamily: 'monospace' }}>
          Esta función requiere un build nativo Android con almacenamiento cifrado habilitado.
        </Text>
      ) : (
        <>
          <Button title={directoryUri ? 'Cambiar carpeta de backups' : 'Elegir carpeta de backups'} onPress={() => void chooseFolder()} disabled={busy} />
          {directoryUri ? (
            <Text selectable style={{ fontFamily: 'monospace', fontSize: 11 }}>
              Carpeta seleccionada: {directoryUri}
            </Text>
          ) : null}
      <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 8 }}>
        CÓDIGO DE RECUPERACIÓN
      </Text>
      <Text style={{ fontFamily: 'monospace' }}>
        Este código es la clave AES-256 del dispositivo. Guardalo fuera del teléfono, por separado
        del archivo .eobak. Quien tenga ambos puede descifrar tus datos. No lo envíes por chats ni
        lo guardes en una captura.
      </Text>
      <Button
        title={busy ? 'Procesando…' : exportedRecoveryCode ? 'Volver a mostrar el código' : 'Mostrar código de recuperación'}
        onPress={() => void showRecoveryCode()}
        disabled={busy}
      />
      {exportedRecoveryCode ? (
        <View style={{ borderWidth: 1, borderColor: '#8B6A32', padding: 10, gap: 8 }}>
          <Text selectable style={{ fontFamily: 'monospace' }}>{exportedRecoveryCode}</Text>
          <Button title="Ocultar código" onPress={() => setExportedRecoveryCode(null)} disabled={busy} />
        </View>
      ) : null}
      <Button
        title={recoveryCodeConfirmed ? 'Código guardado fuera del dispositivo ✓' : 'Ya guardé el código de recuperación'}
        onPress={() => setRecoveryCodeConfirmed(true)}
        disabled={busy}
      />
          <Button title={busy ? 'Procesando…' : 'Crear backup cifrado'} onPress={() => void createBackup()} disabled={busy || !directoryUri || !recoveryCodeConfirmed} />
          <Text style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: 8 }}>BACKUPS EN LA CARPETA</Text>
          {files.length === 0 ? (
            <Text style={{ fontFamily: 'monospace' }}>No se encontraron archivos .eobak en esta carpeta.</Text>
          ) : files.map((entry) => (
            <View key={entry.uri} style={{ paddingVertical: 4 }}>
              <Button
                title={(selectedUri === entry.uri ? 'Seleccionado: ' : 'Usar: ') + entry.name}
                onPress={() => void selectBackup(entry)}
                disabled={busy}
              />
            </View>
          ))}
          {selectedUri ? (
            <View style={{ borderWidth: 1, borderColor: '#8B6A32', padding: 12, gap: 8 }}>
              <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>RESTAURAR: {selectedName}</Text>
              <Text style={{ fontFamily: 'monospace' }}>
                Introducí el código eventops-recovery-v1 que exportaste desde la instalación de origen.
                Se autentica el archivo antes de modificar el almacenamiento local.
              </Text>
              <TextInput
                value={recoveryCode}
                onChangeText={setRecoveryCode}
                placeholder="eventops-recovery-v1:…"
                autoCapitalize="none"
                autoCorrect={false}
                multiline
                editable={!busy}
                style={{ borderWidth: 1, borderColor: '#334', padding: 8, color: '#E6EDF3', minHeight: 72 }}
              />
              <Button title="Verificar y restaurar backup" onPress={confirmRestore} disabled={busy || !selectedContents || recoveryCode.trim().length === 0} />
            </View>
          ) : null}
        </>
      )}

      {busy ? <ActivityIndicator /> : null}
      {message ? <Text style={{ color: '#7EE787', fontFamily: 'monospace' }}>{message}</Text> : null}
      {error ? <Text selectable style={{ color: '#FF6B6B', fontFamily: 'monospace' }}>{error}</Text> : null}
      <Button title="Volver a EventOps" onPress={() => router.replace('/(organizer)/dashboard' as any)} disabled={busy} />
    </ScrollView>
  );
}
