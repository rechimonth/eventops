import { create } from 'zustand';
import type { ConflictSummary } from './conflicts';
import type { RejectedSummary } from './rejectedRows';

// HITO 5: semáforo global de red para la UI.
// 🟢 Sincronizado | 🟡 Guardado Local (offline) | 🔐 Sesión | ⛔ RLS |
// 🧩 Esquema | 🔴 Error. `message` expone la causa real en vez de un genérico.
export type SyncState =
  | 'ok'
  | 'offline'
  | 'syncing'
  | 'auth'
  | 'forbidden'
  | 'schema'
  | 'error';

interface SyncUI {
  state: SyncState;
  pending: number;
  dead: number;
  message: string | null;
  /** HITO 84: instante (ms) del último pull completo exitoso, o null si nunca. */
  lastSyncAt: number | null;
  /** HITO 85: fusiones LWW del último pull exitoso, o null si no hubo. */
  conflicts: ConflictSummary | null;
  /** HITO 86: cambios que el servidor rechazó para siempre, o null. */
  rejected: RejectedSummary | null;
  set: (s: Partial<SyncUI>) => void;
}

export const useSyncUI = create<SyncUI>((set) => ({
  state: 'offline',
  pending: 0,
  dead: 0,
  message: null,
  lastSyncAt: null,
  conflicts: null,
  rejected: null,
  set: (s) => set(s),
}));

export const SEMAPHORE: Record<SyncState, { dot: string; label: string }> = {
  ok: { dot: '🟢', label: 'Sincronizado' },
  offline: { dot: '🟡', label: 'Guardado Local (Offline)' },
  syncing: { dot: '🔵', label: 'Sincronizando…' },
  auth: { dot: '🔐', label: 'Sesión no válida' },
  forbidden: { dot: '⛔', label: 'Sin permiso (RLS)' },
  schema: { dot: '🧩', label: 'Esquema desactualizado' },
  error: { dot: '🔴', label: 'Error de Sync' },
};
