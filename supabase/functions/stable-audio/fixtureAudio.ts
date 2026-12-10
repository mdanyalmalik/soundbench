// Free, deterministic stand-in for Stable Audio (STABLE_AUDIO_PROVIDER=fixture): renders the
// Soundbench engine so the credit/storage path can be exercised without a Stability key.
import { DEFAULT_PATCH, clampPatch } from '../../../src/engine/patch.ts';
import { encodeWav, renderOffline } from '../../../src/engine/offline.ts';
import type { StabilityAudio } from './stabilityClient.ts';

export function fixtureAudio(p: { durationS: number; seed: number; strength?: number }): StabilityAudio {
  const sr = 44100;
  const short = p.strength ?? 0;
  const patch = clampPatch({
    ...DEFAULT_PATCH,
    params: { ...DEFAULT_PATCH.params, release_s: DEFAULT_PATCH.params.release_s * (1 - 0.7 * short), body_decay_s: DEFAULT_PATCH.params.body_decay_s * (1 - 0.6 * short) },
  });
  const ch = renderOffline(patch, [
    { t: 0.05, type: 'on', note: 60, velocity: 0.8 },
    { t: Math.min(p.durationS - 0.5, 1.5), type: 'off', note: 60, velocity: 0 },
  ], { sampleRate: sr, durationS: p.durationS });
  return { bytes: new Uint8Array(encodeWav(ch, sr)), mime: 'audio/wav', ext: 'wav', seed: p.seed, model: 'fixture-engine-note', costCredits: 0, costUsd: 0 };
}
