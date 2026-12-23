import { Stack } from 'expo-router';
import { ThemeProvider } from '../src/theme/ThemeProvider';
import { AuthProvider } from '../src/auth/AuthProvider';
import { SyncSemaphore } from '../src/sync/SyncSemaphore';
import { registerBackgroundPull } from '../src/sync/backgroundPull';
import { isMockMode } from '../src/lib/env';
import * as Sentry from 'sentry-expo';

Sentry.init({ dsn: process.env.EXPO_PUBLIC_SENTRY_DSN, enableInExpoDevelopment: false });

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
      </Stack>
    </ThemeProvider>
    </AuthProvider>
  );
}
