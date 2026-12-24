// Selección del adaptador de almacenamiento local.
// Puro (sin React Native) para poder testearlo en CI.
//
// Regla: producción nativa siempre SQLite persistente. LokiJS en memoria queda
// reservado a mocks/demos; en web se usa LokiJS sobre IndexedDB (persistente).

export type StorageMode = 'sqlite' | 'lokijs-indexeddb' | 'lokijs-memory';

export interface StorageEnv {
  platform: string;
  isMock: boolean;
  forceSqlite: boolean;
}

export function resolveStorageMode(env: StorageEnv): StorageMode {
  if (env.isMock && !env.forceSqlite) return 'lokijs-memory';
  if (env.platform === 'web') return 'lokijs-indexeddb';
  return 'sqlite';
}

export function isPersistentStorage(mode: StorageMode): boolean {
  return mode !== 'lokijs-memory';
}
