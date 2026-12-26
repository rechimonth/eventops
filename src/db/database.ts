import { Database } from '@nozbe/watermelondb';
import LokiJSAdapter from '@nozbe/watermelondb/adapters/lokijs';
import { Platform } from 'react-native';
import { isMockMode } from '../lib/env';
import { schema } from './watermelonSchema';
import { migrations } from './migrations';
import { resolveStorageMode, type StorageMode } from './storageMode';
import {
  EventModel,
  GuestModel,
  ProviderModel,
  BudgetItemModel,
  TimelineNodeModel,
  AuditLogModel,
  PaymentModel,
} from './models';

const DB_NAME = 'eventops';

// Producción nativa: SQLite persistente. Si el módulo nativo no está compilado
// no se cae a LokiJS (perder datos en silencio); se falla con una causa clara.
// LokiJS en memoria queda solo para mocks/demos; en web LokiJS usa IndexedDB.
function createAdapter(mode: StorageMode) {
  switch (mode) {
    case 'sqlite': {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const SQLiteAdapter = require('@nozbe/watermelondb/adapters/sqlite').default;
        return new SQLiteAdapter({
          dbName: DB_NAME,
          schema,
          migrations,
          jsi: true,
          onSetUpError: (error: Error) => console.error('[db] SQLite no pudo inicializar', error),
        });
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        throw new Error(
          '[db] SQLite nativo no disponible. EventOps necesita un dev build/prebuild con ' +
            '@morrowdigital/watermelondb-expo-plugin (Expo Go no incluye WatermelonDB). ' +
            'Para demos usá EXPO_PUBLIC_USE_MOCKS=true. Causa: ' + cause,
        );
      }
    }
    case 'lokijs-indexeddb':
      return new LokiJSAdapter({
        dbName: DB_NAME,
        schema,
        migrations,
        useWebWorker: false,
        useIncrementalIndexedDB: true,
      });
    case 'lokijs-memory':
      console.warn('[db] LokiJS en memoria (mock/demo): los datos NO persisten al cerrar la app.');
      return new LokiJSAdapter({
        dbName: DB_NAME,
        schema,
        migrations,
        useWebWorker: false,
        useIncrementalIndexedDB: false,
      });
  }
}

export const storageMode = resolveStorageMode({
  platform: Platform.OS,
  isMock: isMockMode(),
  forceSqlite: (process.env.EXPO_PUBLIC_USE_SQLITE ?? 'false').toLowerCase() === 'true',
});

export const database = new Database({
  adapter: createAdapter(storageMode),
  modelClasses: [
    EventModel,
    GuestModel,
    ProviderModel,
    BudgetItemModel,
    TimelineNodeModel,
    AuditLogModel,
    PaymentModel,
  ],
});
