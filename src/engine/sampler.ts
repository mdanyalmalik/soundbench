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
