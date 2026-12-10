import { describe, expect, it } from 'vitest';
import { validatePatch } from '../engine/patch.ts';
import { MemoryKV } from './kv';
import { LocalDataProvider } from './localProvider';
import { PatchApiError } from './types';

const make = () => new LocalDataProvider(new MemoryKV(), { limits: { guest: 3, global: 10, presenter: 1 } });

describe('LocalDataProvider', () => {
  it('generate creates instrument + kept v1 with a valid fixture patch', async () => {
    const p = make();
    const res = await p.requestPatch({ action: 'generate', idempotency_key: 'k1', brief: 'glassy electric piano' });
    expect(res.version.version_number).toBe(1);
    expect(res.version.status).toBe('kept');
    expect(res.version.provider).toBe('fixture');
    expect(validatePatch(res.version.patch).ok).toBe(true);
    expect(res.budget.guest_remaining).toBe(2);
    const snap = await p.loadAll();
    expect(snap.instruments[0].current_version_id).toBe(res.version.id);
  });

  it('is deterministic and dedups retries without charging', async () => {
    const p = make();
    const a = await p.requestPatch({ action: 'generate', idempotency_key: 'k1', brief: 'glassy electric piano' });
    const b = await p.requestPatch({ action: 'generate', idempotency_key: 'k1', brief: 'glassy electric piano' });
    expect(b.deduplicated).toBe(true);
    expect(b.version.id).toBe(a.version.id);
    expect((await p.getBudget()).guest_remaining).toBe(2);
    expect((await p.loadAll()).instruments).toHaveLength(1);
    const other = await make().requestPatch({ action: 'generate', idempotency_key: 'x', brief: 'glassy electric piano' });
    expect(other.version.patch).toEqual(a.version.patch);
  });

  it('refine creates a candidate; keep moves current, discard keeps the row', async () => {
    const p = make();
    const g = await p.requestPatch({ action: 'generate', idempotency_key: 'k1', brief: 'glassy electric piano' });
    const r = await p.requestPatch({
      action: 'refine',
      idempotency_key: 'k2',
      instrument_id: g.instrument.id,
      base_version_id: g.version.id,
      instruction: 'keep the strike, shorten the ringing',
    });
    expect(r.version).toMatchObject({ version_number: 2, status: 'candidate', parent_version_id: g.version.id });
    expect(r.version.patch.params.release_s).toBeLessThan(g.version.patch.params.release_s);
    expect((r.version.patch.params as Record<string, number>).fm_index).toBe((g.version.patch.params as Record<string, number>).fm_index);
    await p.setVersionStatus(r.version.id, 'kept');
    expect((await p.loadAll()).instruments[0].current_version_id).toBe(r.version.id);
    await expect(p.setVersionStatus(r.version.id, 'discarded')).rejects.toThrow();

    const redo = await p.requestPatch({ action: 'redo', idempotency_key: 'k3', instrument_id: g.instrument.id });
    expect(redo.version).toMatchObject({ version_number: 3, parent_version_id: r.version.id, status: 'candidate' });
    await p.setVersionStatus(redo.version.id, 'discarded');
    const snap = await p.loadAll();
    expect(snap.versions.find((v) => v.id === redo.version.id)?.status).toBe('discarded');
    expect(snap.instruments[0].current_version_id).toBe(r.version.id);
  });

  it('exhausted budget returns 402 but takes still save and load', async () => {
    const p = make();
    const g = await p.requestPatch({ action: 'generate', idempotency_key: 'a', brief: 'felt piano' });
    await p.requestPatch({ action: 'redo', idempotency_key: 'b', instrument_id: g.instrument.id });
    await p.requestPatch({ action: 'redo', idempotency_key: 'c', instrument_id: g.instrument.id });
    const err = await p
      .requestPatch({ action: 'redo', idempotency_key: 'd', instrument_id: g.instrument.id })
      .catch((e) => e);
    expect(err).toBeInstanceOf(PatchApiError);
    expect(err).toMatchObject({ code: 'budget_exhausted', status: 402, pool: 'guest' });
    // presenter pool still works
    const pres = await p.requestPatch({
      action: 'redo', idempotency_key: 'e', instrument_id: g.instrument.id, use_presenter_credit: true, presenter_code: 'x',
    });
    expect(pres.budget.presenter_remaining).toBe(0);

    const take = await p.saveTake({
      instrument_id: g.instrument.id,
      version_id: g.version.id,
      midi_events: [{ t: 0, type: 'on', note: 60, velocity: 0.8 }],
      duration_s: 1,
      bpm: 92,
      time_signature: '4/4',
      wav: new Blob([new Uint8Array([1, 2, 3])]),
    });
    expect(take.name).toBe('Take 01');
    expect((await p.loadTakeAudio(take))?.size).toBe(3);
  });

  it('rejects invalid requests without charging', async () => {
    const p = make();
    await expect(p.requestPatch({ action: 'generate', idempotency_key: 'a', brief: ' ' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(p.requestPatch({ action: 'redo', idempotency_key: 'b', instrument_id: 'nope' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await p.getBudget()).guest_remaining).toBe(3);
  });
});
