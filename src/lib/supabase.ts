import { createClient } from '@supabase/supabase-js';
import { supabaseAuthOptions } from './authStorage';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
const anon = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '';

if (!url || !anon) console.warn('[supabase] faltan EXPO_PUBLIC_SUPABASE_URL/ANON_KEY (ver .env.example)');

// HITO 49: sin `auth.storage`, GoTrue usa localStorage o, en React Native,
// memoria: la sesión se perdía al reiniciar. AsyncStorage la conserva.
export const supabase = createClient(url, anon, {
  auth: supabaseAuthOptions(),
});
