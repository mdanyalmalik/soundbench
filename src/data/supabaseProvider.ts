import { createClient, FunctionsHttpError, type SupabaseClient } from '@supabase/supabase-js';
import {
  PatchApiError,
  type Budget,
  type DataProvider,
  type NewTake,
  type PatchErrorCode,
  type PatchRequest,
  type PatchResponse,
  type PatchVersion,
  type Snapshot,
  type Take,
} from './types';

const VERSION_COLS =
  'id, instrument_id, version_number, parent_version_id, action, instruction, patch, status, provider, model, latency_ms, cost_usd, created_at';

/** Supabase backend: anonymous auth, RLS-guarded tables, private Storage, Edge Function `patch`. */
export class SupabaseDataProvider implements DataProvider {
  readonly mode = 'supabase' as const;
  private sb: SupabaseClient;
  private userId = '';

  constructor(url: string, anonKey: string) {
    this.sb = createClient(url, anonKey, { auth: { persistSession: true, autoRefreshToken: true } });
  }

  private initP: Promise<void> | null = null;

  /** Idempotent: concurrent callers share one anonymous sign-in. */
  init() {
    return (this.initP ??= this.signIn());
  }

  private async signIn() {
    const { data } = await this.sb.auth.getSession();
    let user = data.session?.user;
    if (!user) {
      const res = await this.sb.auth.signInAnonymously();
      if (res.error) throw res.error;
      user = res.data.user ?? undefined;
    }
    if (!user) throw new Error('Anonymous sign-in failed');
    this.userId = user.id;
  }

  async loadAll(): Promise<Snapshot> {
    const [i, v, t] = await Promise.all([
      this.sb.from('instruments').select('id, name, brief, created_at, current_version_id').order('created_at'),
      this.sb.from('patch_versions').select(VERSION_COLS).order('version_number'),
      this.sb
        .from('takes')
        .select('id, instrument_id, version_id, name, midi_events, duration_s, bpm, time_signature, storage_path, created_at')
        .order('created_at'),
    ]);
    for (const r of [i, v, t]) if (r.error) throw r.error;
    return { instruments: i.data ?? [], versions: (v.data ?? []) as PatchVersion[], takes: (t.data ?? []) as Take[] };
  }

  async getBudget(): Promise<Budget> {
    const { data, error } = await this.sb.rpc('get_my_budget');
    if (error) throw error;
    return data as Budget;
  }

  async requestPatch(req: PatchRequest): Promise<PatchResponse> {
    const { data, error } = await this.sb.functions.invoke('patch', { body: req });
    if (!error) return data as PatchResponse;
    if (error instanceof FunctionsHttpError) {
      const res = error.context as Response;
      let body: { error?: { code?: PatchErrorCode; message?: string; pool?: 'guest' | 'global' | 'presenter' } } = {};
      try {
        body = await res.json();
      } catch {
        /* non-JSON error */
      }
      throw new PatchApiError(
        body.error?.code ?? (res.status === 401 ? 'unauthenticated' : 'provider_error'),
        body.error?.message ?? `HTTP ${res.status}`,
        res.status,
        body.error?.pool,
      );
    }
    throw new PatchApiError('network', error.message);
  }

  async setVersionStatus(versionId: string, status: 'kept' | 'discarded') {
    const { data, error } = await this.sb.rpc('set_version_status', { p_version_id: versionId, p_status: status });
    if (error) throw error;
    return data as PatchVersion;
  }

  async saveTake(t: NewTake): Promise<Take> {
    const id = crypto.randomUUID();
    const path = `${this.userId}/${id}.wav`;
    const up = await this.sb.storage.from('takes').upload(path, t.wav, { contentType: 'audio/wav', upsert: false });
    if (up.error) throw up.error;
    const { count } = await this.sb
      .from('takes')
      .select('id', { count: 'exact', head: true })
      .eq('instrument_id', t.instrument_id);
    const { data, error } = await this.sb
      .from('takes')
      .insert({
        id,
        instrument_id: t.instrument_id,
        version_id: t.version_id,
        name: `Take ${String((count ?? 0) + 1).padStart(2, '0')}`,
        midi_events: t.midi_events,
        duration_s: t.duration_s,
        bpm: t.bpm,
        time_signature: t.time_signature,
        storage_path: path,
      })
      .select()
      .single();
    if (error) throw error;
    return data as Take;
  }

  async loadSample(samplePath: string): Promise<ArrayBuffer> {
    const { data, error } = await this.sb.storage.from('samples').download(samplePath.replace(/^samples\//, ''));
    if (error || !data) throw error ?? new Error('sample download failed');
    return data.arrayBuffer();
  }

  async loadTakeAudio(take: Take) {
    if (!take.storage_path) return null;
    const { data, error } = await this.sb.storage.from('takes').download(take.storage_path);
    if (error) return null;
    return data;
  }
}
