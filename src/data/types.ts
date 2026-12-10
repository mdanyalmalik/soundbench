import type { AnyPatch } from '../engine/patch.ts';
import type { MidiEvent } from '../engine/phrase.ts';

export type PatchAction = 'generate' | 'redo' | 'refine';
export type VersionStatus = 'candidate' | 'kept' | 'discarded';

export type Instrument = {
  id: string;
  name: string;
  brief: string;
  created_at: string;
  current_version_id: string | null;
};

export type PatchVersion = {
  id: string;
  instrument_id: string;
  version_number: number;
  parent_version_id: string | null;
  action: PatchAction;
  instruction: string | null;
  patch: AnyPatch;
  status: VersionStatus;
  provider: string;
  model: string;
  latency_ms: number;
  cost_usd: number | null;
  created_at: string;
};

export type Take = {
  id: string;
  instrument_id: string;
  version_id: string;
  name: string;
  midi_events: MidiEvent[];
  duration_s: number;
  bpm: number;
  time_signature: string;
  storage_path: string | null;
  created_at: string;
};

export type Budget = {
  guest_remaining: number;
  guest_limit: number;
  global_remaining: number;
  presenter_remaining: number;
};

/** CONTRACT §2 request (+ optional presenter_code, see Proposed changes). */
export type PatchRequest = {
  action: PatchAction;
  idempotency_key: string;
  instrument_id?: string;
  brief?: string;
  instruction?: string;
  base_version_id?: string;
  use_presenter_credit?: boolean;
  presenter_code?: string;
};

export type PatchResponse = {
  instrument: Pick<Instrument, 'id' | 'name' | 'brief' | 'created_at'>;
  version: PatchVersion;
  budget: Budget;
  deduplicated: boolean;
};

export type PatchErrorCode =
  | 'unauthenticated'
  | 'invalid_request'
  | 'budget_exhausted'
  | 'in_flight'
  | 'provider_error'
  | 'presenter_denied'
  | 'provider_out_of_credits'
  | 'provider_rate_limited'
  | 'network';

export class PatchApiError extends Error {
  constructor(
    public code: PatchErrorCode,
    message: string,
    public status = 0,
    public pool?: 'guest' | 'global' | 'presenter',
  ) {
    super(message);
  }
}

export type NewTake = {
  instrument_id: string;
  version_id: string;
  midi_events: MidiEvent[];
  duration_s: number;
  bpm: number;
  time_signature: string;
  wav: Blob;
};

export type Snapshot = { instruments: Instrument[]; versions: PatchVersion[]; takes: Take[] };

/** One interface for local (IndexedDB + fixture) and Supabase backends. */
export interface DataProvider {
  readonly mode: 'local' | 'supabase';
  init(): Promise<void>;
  loadAll(): Promise<Snapshot>;
  requestPatch(req: PatchRequest): Promise<PatchResponse>;
  setVersionStatus(versionId: string, status: 'kept' | 'discarded'): Promise<PatchVersion>;
  saveTake(take: NewTake): Promise<Take>;
  loadTakeAudio(take: Take): Promise<Blob | null>;
  /** Sampler (v2) source WAV; `samplePath` is the patch's `samples/{uid}/{id}.wav`. */
  loadSample(samplePath: string): Promise<ArrayBuffer>;
  getBudget(): Promise<Budget>;
}
