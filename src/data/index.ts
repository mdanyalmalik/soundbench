import { IndexedDbKV } from './kv';
import { LocalDataProvider } from './localProvider';
import type { DataProvider } from './types';

export * from './types';

/**
 * VITE_DATA_MODE=supabase uses the real backend; anything else (default) runs fully local.
 * The Supabase client is loaded lazily so local mode doesn't ship it on the critical path.
 */
let shared: Promise<DataProvider> | null = null;

/** Memoized: one provider (and one anonymous sign-in) per page, even under StrictMode. */
export function createDataProvider(): Promise<DataProvider> {
  return (shared ??= makeProvider());
}

async function makeProvider(): Promise<DataProvider> {
  const env = import.meta.env;
  if (env.VITE_DATA_MODE === 'supabase') {
    if (!env.VITE_SUPABASE_URL || !env.VITE_SUPABASE_ANON_KEY)
      throw new Error('VITE_DATA_MODE=supabase needs VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY');
    const { SupabaseDataProvider } = await import('./supabaseProvider');
    return new SupabaseDataProvider(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY);
  }
  return new LocalDataProvider(new IndexedDbKV(), { latencyMs: 400 });
}
