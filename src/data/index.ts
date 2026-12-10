import { IndexedDbKV } from './kv';
import { LocalDataProvider } from './localProvider';
import { SupabaseDataProvider } from './supabaseProvider';
import type { DataProvider } from './types';

export * from './types';

/** VITE_DATA_MODE=supabase uses the real backend; anything else (default) runs fully local. */
export function createDataProvider(): DataProvider {
  const env = import.meta.env;
  if (env.VITE_DATA_MODE === 'supabase') {
    if (!env.VITE_SUPABASE_URL || !env.VITE_SUPABASE_ANON_KEY)
      throw new Error('VITE_DATA_MODE=supabase needs VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY');
    return new SupabaseDataProvider(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY);
  }
  return new LocalDataProvider(new IndexedDbKV(), { latencyMs: 400 });
}
