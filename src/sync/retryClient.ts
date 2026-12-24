import { supabase } from '../lib/supabase';
import type { RetryClient } from './retryDrain';

// Adaptador real de RetryClient sobre Supabase para el drenaje de la cola.
// 'upsert' sube la fila; 'softDelete' hace update { is_deleted: true } por id
// (nunca DELETE real). Se aísla acá para que retryDrain.ts quede sin imports
// de red y sea testeable en CI.
export function createSupabaseRetryClient(): RetryClient {
  return {
    async upsert(table, row) {
      const { error } = await supabase.from(table).upsert(row);
      return { error };
    },
    async softDelete(table, id, patch) {
      const { error } = await supabase.from(table).update(patch).eq('id', id);
      return { error };
    },
  };
}
