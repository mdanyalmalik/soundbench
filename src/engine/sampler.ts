// One-shot sampler: plays a single recorded note re-pitched across the keyboard (pure TS).
// Used for the Stable Audio entry: a generated note is pitch-detected, then mapped here.
import type { MidiEvent } from './phrase.ts';

export interface SamplerSource {
  channels: Float32Array[];
  sampleRate: number;
  /** fractional MIDI pitch of the recorded note (from detectPitch) */
  rootMidi: number;
  /** sample index where the note starts (leading silence is skipped) */
  onset: number;
  /** optional sample index where the note's usable region ends (e.g. the next strike); a 20 ms fade precedes it */
  end?: number;
}

export interface SamplerOptions {
  sampleRate: number;
  durationS: number;
  /** key-up damper time constant, s (same for every take so takes stay comparable) */
  releaseS?: number;
  /** fixed playback gain (shared with the FM engine) */
  gain?: number;
}

/** Renders MIDI events through the sampler: stereo, dry. Re-pitching uses 4-point Hermite interpolation. */
export function renderSampler(src: SamplerSource, events: MidiEvent[], opts: SamplerOptions): Float32Array[] {
  const sr = opts.sampleRate;
  const n = Math.round(opts.durationS * sr);
  const release = opts.releaseS ?? 0.8;
  const gain = opts.gain ?? 1;
  const ins = src.channels.length === 1 ? [src.channels[0], src.channels[0]] : src.channels.slice(0, 2);
  const len = src.end != null && src.end > src.onset ? Math.min(src.end, ins[0].length) : ins[0].length;
  const tailFade = Math.round(0.02 * src.sampleRate);
  const out = [new Float32Array(n), new Float32Array(n)];
  const preroll = Math.round(0.002 * src.sampleRate);
  const start0 = Math.max(0, src.onset - preroll);
  const fade = Math.round(0.002 * sr);
  const ons = events.filter((e) => e.type === 'on');
  for (const on of ons) {
    const off = events.find((e) => e.type === 'off' && e.note === on.note && e.t > on.t);
    const step = Math.pow(2, (on.note - src.rootMidi) / 12) * (src.sampleRate / sr);
    const pos0 = Math.round(on.t * sr);
    const offAt = off ? Math.round(off.t * sr) : Infinity;
    const kr = Math.exp(-1 / (release * sr));
    let rel = 1;
    for (let i = 0; pos0 + i < n; i++) {
      const p = start0 + i * step;
      const k = Math.floor(p);
      if (k + 2 >= len) break;
      if (pos0 + i >= offAt) { rel *= kr; if (rel < 1e-5) break; }
      const f = p - k;
      const tail = src.end != null ? Math.min(1, (len - p) / tailFade) : 1;
      const env = on.velocity * rel * (i < fade ? i / fade : 1) * tail * gain;
      for (let c = 0; c < 2; c++) {
        const x = ins[c];
        const xm = k > 0 ? x[k - 1] : x[k], x0 = x[k], x1 = x[k + 1], x2 = x[k + 2];
        const c1 = 0.5 * (x1 - xm), c2 = xm - 2.5 * x0 + 2 * x1 - 0.5 * x2, c3 = 0.5 * (x2 - xm) + 1.5 * (x0 - x1);
        out[c][pos0 + i] += env * (((c3 * f + c2) * f + c1) * f + x0);
      }
    }
  }
  return out;
}

// ---- Sampler patch: one generated note + envelope/tone/reverb a language model can refine. ----
import { LowPass, Reverb, dbToGain } from './dsp.ts';

export type SamplerParamKey = 'attack_s' | 'hold_decay_s' | 'release_s' | 'tone_hz' | 'reverb_mix' | 'reverb_size_s' | 'gain_db';
export type SamplerParams = Record<SamplerParamKey, number>;

export const SAMPLER_SPECS: Record<SamplerParamKey, { min: number; max: number; default: number; description: string }> = {
  attack_s: { min: 0.001, max: 0.5, default: 0.003, description: 'Fade-in time constant at note start. Larger softens the onset of the recorded note.' },
  hold_decay_s: { min: 0.2, max: 30, default: 30, description: 'Extra exponential decay applied while the key is held, on top of the recording. 30 = keep the recording as is; small = notes fade quickly.' },
  release_s: { min: 0.02, max: 2, default: 0.3, description: 'Time constant of the fade after key-up.' },
  tone_hz: { min: 500, max: 18000, default: 16000, description: 'Low-pass cutoff. Lower removes air, hiss and brightness.' },
  reverb_mix: { min: 0, max: 0.6, default: 0.12, description: 'Room reverb wet level. 0 = completely dry.' },
  reverb_size_s: { min: 0.3, max: 6, default: 1.5, description: 'Reverb decay time.' },
  gain_db: { min: -18, max: 6, default: 0, description: 'Output trim.' },
};
export const SAMPLER_KEYS = Object.keys(SAMPLER_SPECS) as SamplerParamKey[];

export function validateSamplerParams(x: unknown): { ok: true; params: SamplerParams } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (typeof x !== 'object' || x === null) return { ok: false, errors: ['sampler params must be an object'] };
  const o = x as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(k in SAMPLER_SPECS)) errors.push(`unknown sampler param "${k}"`);
  for (const k of SAMPLER_KEYS) {
    const v = o[k], s = SAMPLER_SPECS[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) errors.push(`${k} must be a number`);
    else if (v < s.min || v > s.max) errors.push(`${k}=${v} outside ${s.min}–${s.max}`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, params: o as SamplerParams };
}

/** Sampler + envelope + tone + reverb, at the engine's fixed playback gain. Stereo, post-effects. */
export function renderSamplerPatch(src: SamplerSource, p: SamplerParams, events: MidiEvent[], opts: { sampleRate: number; durationS: number }): Float32Array[] {
  const sr = opts.sampleRate;
  const n = Math.round(opts.durationS * sr);
  const ins = src.channels.length === 1 ? [src.channels[0], src.channels[0]] : src.channels.slice(0, 2);
  const len = src.end != null && src.end > src.onset ? Math.min(src.end, ins[0].length) : ins[0].length;
  const tailFade = Math.round(0.02 * src.sampleRate);
  const L = new Float32Array(n), R = new Float32Array(n);
  const start0 = Math.max(0, src.onset - Math.round(0.002 * src.sampleRate));
  const ka = Math.exp(-1 / (p.attack_s * sr)), kh = Math.exp(-1 / (p.hold_decay_s * sr)), kr = Math.exp(-1 / (p.release_s * sr));
  for (const on of events.filter((e) => e.type === 'on')) {
    const off = events.find((e) => e.type === 'off' && e.note === on.note && e.t > on.t);
    const step = Math.pow(2, (on.note - src.rootMidi) / 12) * (src.sampleRate / sr);
    const pos0 = Math.round(on.t * sr), offAt = off ? Math.round(off.t * sr) : Infinity;
    let att = 1, hold = 1, rel = 1;
    for (let i = 0; pos0 + i < n; i++) {
      const q = start0 + i * step, k = Math.floor(q);
      if (k + 2 >= len) break;
      if (pos0 + i >= offAt) { rel *= kr; if (rel < 1e-5) break; }
      const f = q - k;
      const tail = src.end != null ? Math.min(1, (len - q) / tailFade) : 1;
      const env = on.velocity * (1 - att) * hold * rel * tail;
      att *= ka; hold *= kh;
      for (let c = 0; c < 2; c++) {
        const x = ins[c];
        const xm = k > 0 ? x[k - 1] : x[k], x0 = x[k], x1 = x[k + 1], x2 = x[k + 2];
        const c1 = 0.5 * (x1 - xm), c2 = xm - 2.5 * x0 + 2 * x1 - 0.5 * x2, c3 = 0.5 * (x2 - xm) + 1.5 * (x0 - x1);
        (c ? R : L)[pos0 + i] += env * (((c3 * f + c2) * f + c1) * f + x0);
      }
    }
  }
  const lpL = new LowPass(), lpR = new LowPass();
  lpL.set(p.tone_hz, sr); lpR.set(p.tone_hz, sr);
  lpL.process(L, 0, n); lpR.process(R, 0, n);
  const rv = new Reverb(sr); rv.setSize(p.reverb_size_s);
  rv.process(L, R, 0, n, p.reverb_mix);
  const g = 0.28 * dbToGain(p.gain_db);
  for (let i = 0; i < n; i++) { L[i] *= g; R[i] *= g; }
  return [L, R];
}
