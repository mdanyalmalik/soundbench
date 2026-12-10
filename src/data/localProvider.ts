import { clampPatch, validatePatch } from '../engine/patch.ts';
import { FIXTURE_MODEL, fixtureGenerate, fixtureRefine } from '../shared/fixturePatch';
import { BudgetLedger, type BudgetLimits, type LedgerState } from './budget';
import type { KVStore } from './kv';
import {
  PatchApiError,
  type Budget,
  type DataProvider,
  type Instrument,
  type NewTake,
  type PatchRequest,
  type PatchResponse,
  type PatchVersion,
  type Snapshot,
  type Take,
} from './types';

type LocalDb = Snapshot & { ledger: LedgerState };

export const LOCAL_OWNER = 'local-guest';
export const LOCAL_LIMITS: BudgetLimits = { guest: 3, global: 150, presenter: 10 };

/**
 * Offline backend: IndexedDB records + the deterministic fixture provider.
 * Generation still goes through the same budget/idempotency ledger semantics as the
 * Supabase SQL so the credit counter and exhausted state can be demoed without infra.
 */
export class LocalDataProvider implements DataProvider {
  readonly mode = 'local' as const;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private kv: KVStore,
    private opts: { limits?: BudgetLimits; latencyMs?: number; now?: () => number } = {},
  ) {}

  async init() {}

  /** Serialize all read-modify-write operations. */
  private run<T>(fn: (db: LocalDb) => Promise<T> | T): Promise<T> {
    const next = this.queue.then(async () => {
      const db = (await this.kv.get<LocalDb>('db')) ?? { instruments: [], versions: [], takes: [], ledger: { rows: [] } };
      const out = await fn(db);
      await this.kv.set('db', db);
      return out;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private ledger(db: LocalDb) {
    return new BudgetLedger(db.ledger, this.opts.limits ?? LOCAL_LIMITS, this.opts.now);
  }

  async loadAll(): Promise<Snapshot> {
    return this.run(({ instruments, versions, takes }) => ({ instruments, versions, takes }));
  }

  async getBudget(): Promise<Budget> {
    return this.run((db) => this.ledger(db).remaining(LOCAL_OWNER));
  }

  async requestPatch(req: PatchRequest): Promise<PatchResponse> {
    const started = this.opts.now?.() ?? Date.now();
    if (!req.idempotency_key) throw new PatchApiError('invalid_request', 'idempotency_key required', 400);
    if (req.action === 'generate' && !req.brief?.trim()) throw new PatchApiError('invalid_request', 'brief required', 400);
    if (req.action === 'refine' && (!req.instruction?.trim() || !req.base_version_id))
      throw new PatchApiError('invalid_request', 'instruction and base_version_id required', 400);
    if (req.action !== 'generate' && !req.instrument_id)
      throw new PatchApiError('invalid_request', 'instrument_id required', 400);
    if (req.use_presenter_credit && !req.presenter_code?.trim())
      throw new PatchApiError('invalid_request', 'presenter_code required', 400);

    // Phase 1: reserve (atomic w.r.t. other local calls).
    const reserved = await this.run((db) => {
      const r = this.ledger(db).reserve<PatchResponse>(LOCAL_OWNER, req.idempotency_key, !!req.use_presenter_credit);
      return { r, budget: this.ledger(db).remaining(LOCAL_OWNER) };
    });
    const { r } = reserved;
    if (r.status === 'duplicate') return { ...r.result, budget: reserved.budget, deduplicated: true };
    if (r.status === 'in_flight') throw new PatchApiError('in_flight', 'This request is still running.', 409);
    if (r.status === 'exhausted')
      throw new PatchApiError('budget_exhausted', `The ${r.pool} generation budget is used up.`, 402, r.pool);

    // Phase 2: "provider call" (fixture) + write, then finalize; release on any failure.
    if (this.opts.latencyMs) await new Promise((res) => setTimeout(res, this.opts.latencyMs));
    try {
      return await this.run((db) => {
        const now = new Date().toISOString();
        let instrument: Instrument;
        let parent: PatchVersion | undefined;
        let draft;
        if (req.action === 'generate') {
          draft = fixtureGenerate(req.brief!);
          instrument = { id: crypto.randomUUID(), name: draft.name, brief: req.brief!.trim(), created_at: now, current_version_id: null };
          db.instruments.push(instrument);
        } else {
          const found = db.instruments.find((i) => i.id === req.instrument_id);
          if (!found) throw new PatchApiError('invalid_request', 'unknown instrument', 400);
          instrument = found;
          const versions = db.versions.filter((v) => v.instrument_id === instrument.id);
          if (req.action === 'redo') {
            parent = versions.find((v) => v.id === instrument.current_version_id);
            const redoCount = versions.filter((v) => v.action === 'redo').length + 1;
            draft = fixtureGenerate(instrument.brief, redoCount);
            draft.name = parent?.patch.name ?? draft.name;
          } else {
            parent = versions.find((v) => v.id === req.base_version_id);
            if (!parent) throw new PatchApiError('invalid_request', 'unknown base version', 400);
            draft = fixtureRefine(parent.patch, req.instruction!);
          }
        }
        const patch = clampPatch({ schema_version: 1, engine: 'soundbench-fm/1', ...draft });
        const valid = validatePatch(patch);
        if (!valid.ok) throw new PatchApiError('provider_error', valid.errors.join('; '), 502);
        const versionNumber = Math.max(0, ...db.versions.filter((v) => v.instrument_id === instrument.id).map((v) => v.version_number)) + 1;
        const version: PatchVersion = {
          id: crypto.randomUUID(),
          instrument_id: instrument.id,
          version_number: versionNumber,
          parent_version_id: parent?.id ?? null,
          action: req.action,
          instruction: req.action === 'refine' ? req.instruction!.trim() : null,
          patch: valid.patch,
          status: req.action === 'generate' ? 'kept' : 'candidate',
          provider: 'fixture',
          model: FIXTURE_MODEL,
          latency_ms: Math.round((this.opts.now?.() ?? Date.now()) - started),
          cost_usd: 0,
          created_at: now,
        };
        db.versions.push(version);
        if (req.action === 'generate') instrument.current_version_id = version.id;
        const ledger = this.ledger(db);
        const response: PatchResponse = {
          instrument: { id: instrument.id, name: instrument.name, brief: instrument.brief, created_at: instrument.created_at },
          version,
          budget: ledger.remaining(LOCAL_OWNER),
          deduplicated: false,
        };
        ledger.finalize(r.ledgerId, response);
        response.budget = ledger.remaining(LOCAL_OWNER);
        return response;
      });
    } catch (e) {
      await this.run((db) => this.ledger(db).release(r.ledgerId));
      throw e instanceof PatchApiError ? e : new PatchApiError('provider_error', String(e), 502);
    }
  }

  async setVersionStatus(versionId: string, status: 'kept' | 'discarded') {
    return this.run((db) => {
      const v = db.versions.find((x) => x.id === versionId);
      if (!v) throw new Error('unknown version');
      if (v.status !== 'candidate') throw new Error(`version is already ${v.status}`);
      v.status = status;
      if (status === 'kept') {
        const inst = db.instruments.find((i) => i.id === v.instrument_id)!;
        inst.current_version_id = v.id;
      }
      return v;
    });
  }

  async saveTake(t: NewTake): Promise<Take> {
    const id = crypto.randomUUID();
    await this.kv.set(`audio:${id}`, t.wav);
    return this.run((db) => {
      const n = db.takes.filter((x) => x.instrument_id === t.instrument_id).length + 1;
      const take: Take = {
        id,
        instrument_id: t.instrument_id,
        version_id: t.version_id,
        name: `Take ${String(n).padStart(2, '0')}`,
        midi_events: t.midi_events,
        duration_s: t.duration_s,
        bpm: t.bpm,
        time_signature: t.time_signature,
        storage_path: `local/${id}.wav`,
        created_at: new Date().toISOString(),
      };
      db.takes.push(take);
      return take;
    });
  }

  async loadSample(_samplePath: string): Promise<ArrayBuffer> {
    throw new Error('Sampler patches need the Supabase backend');
  }

  async loadTakeAudio(take: Take) {
    return (await this.kv.get<Blob>(`audio:${take.id}`)) ?? null;
  }
}
