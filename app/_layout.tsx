import { Stack } from 'expo-router';
import { ThemeProvider } from '../src/theme/ThemeProvider';
import { AuthProvider } from '../src/auth/AuthProvider';
import { SyncSemaphore } from '../src/sync/SyncSemaphore';
import { registerBackgroundPull } from '../src/sync/backgroundPull';
import { initFieldEncryption } from '../src/db/keyStore';
import { sealExistingRows } from '../src/db/sealExisting';
import { findExistingEncryptedData } from '../src/db/keyRecoveryGuard';
import { database } from '../src/db/database';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isMockMode } from '../src/lib/env';
import * as Sentry from 'sentry-expo';

Sentry.init({ dsn: process.env.EXPO_PUBLIC_SENTRY_DSN, enableInExpoDevelopment: false });

// HITO 54: la llave del cifrado en reposo se resuelve antes de que la UI lea
// la base. No bloquea el render: si llega tarde, el motor de sync la espera
// antes de traer datos (ver syncEngine).
if (!isMockMode()) {
  void initFieldEncryption({
    // Nunca generar una clave nueva hasta comprobar SQLite y las colas cifradas.
    // Si la inspección falla, el arranque queda bloqueado en vez de arriesgar datos.
    probeExistingEncryptedData: () => findExistingEncryptedData(database, AsyncStorage),
  }).then(async (state) => {
    // El sellado legacy compite con la sincronización y las escrituras locales.
    // Se ejecuta con la misma exclusividad que un backup/restauración.
    if (state.status === 'enabled') {
      const { withExclusiveLocalMaintenance } = await import('../src/db/localBackup');
      await withExclusiveLocalMaintenance(() => sealExistingRows(database, { store: AsyncStorage })).then((report) => {
        if (report.failed > 0) {
          console.warn(`[db] ${report.failed} filas legacy siguen pendientes de cifrado.`);
        }
      });
    }
  }).catch((error) => {
    console.warn('[db] no se pudo completar la inicialización del cifrado local', error);
  });
}

// HITO 51: el pull periódico vive en el proceso React y muere al cerrar la app.
// Al cargar el bundle (también en un arranque headless de background fetch) se
// registra la tarea; si no hay módulos nativos (web/Expo Go) no hace nada.
if (!isMockMode()) void registerBackgroundPull();

export default function Layout() {
  return (
    <AuthProvider>
    <ThemeProvider>
      <SyncSemaphore />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(auth)/login" />
        <Stack.Screen name="(organizer)/dashboard" />
        <Stack.Screen name="(guest)/kiosk" />
        <Stack.Screen name="invite/[token]" />
        <Stack.Screen name="rsvp/[slug]" />
        <Stack.Screen name="backup" />
      </Stack>
    </ThemeProvider>
    </AuthProvider>
  );
}
