// Root-pitch detection for a single recorded note (pure TS). YIN on the sustained part after the onset.

export interface PitchResult {
  /** detected fundamental, Hz */
  hz: number;
  /** fractional MIDI note (69 = A4) */
  midi: number;
  /** nearest MIDI note */
  root: number;
  /** deviation from `root` in cents */
  cents: number;
  /** 0–1, fraction of analysis frames agreeing with the median within ±50 cents */
  confidence: number;
  /** sample index of the detected onset */
  onset: number;
}

export function toMono(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (const c of channels) for (let i = 0; i < n; i++) out[i] += c[i] / channels.length;
  return out;
}

/** First sample where the 5 ms RMS envelope exceeds `rel` × its maximum, backed off 3 ms. */
export function detectOnset(x: Float32Array, sr: number, rel = 0.1): number {
  const w = Math.max(1, Math.round(0.005 * sr));
  const env: number[] = [];
  let max = 0;
  for (let s = 0; s + w <= x.length; s += w) {
    let sum = 0;
    for (let i = s; i < s + w; i++) sum += x[i] * x[i];
    const r = Math.sqrt(sum / w);
    env.push(r);
    if (r > max) max = r;
  }
  const k = env.findIndex((r) => r >= rel * max);
  return Math.max(0, (k < 0 ? 0 : k) * w - Math.round(0.003 * sr));
}

/** YIN f0 of one frame; returns 0 if aperiodic. */
function yin(x: Float32Array, start: number, size: number, sr: number, fmin: number, fmax: number, threshold = 0.12): number {
  const tauMin = Math.floor(sr / fmax);
  const tauMax = Math.min(Math.ceil(sr / fmin), size - 1);
  const d = new Float64Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let s = 0;
    for (let i = 0; i < size; i++) {
      const v = x[start + i] - x[start + i + tau];
      s += v * v;
    }
    d[tau] = s;
  }
  // cumulative mean normalized difference
  const cm = new Float64Array(tauMax + 1);
  cm[0] = 1;
  let run = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    run += d[tau];
    cm[tau] = run > 0 ? (d[tau] * tau) / run : 1;
  }
  let tau = -1;
  for (let t = Math.max(2, tauMin); t < tauMax; t++) {
    if (cm[t] < threshold) {
      while (t + 1 < tauMax && cm[t + 1] < cm[t]) t++;
      tau = t;
      break;
    }
  }
  if (tau < 0) return 0;
  // parabolic interpolation
  const a = cm[tau - 1], b = cm[tau], c = cm[tau + 1];
  const den = a - 2 * b + c;
  const shift = den !== 0 ? (0.5 * (a - c)) / den : 0;
  return sr / (tau + shift);
}

export function detectPitch(channels: Float32Array[], sr: number, opts: { fmin?: number; fmax?: number } = {}): PitchResult | null {
  const x = toMono(channels);
  const fmin = opts.fmin ?? 50, fmax = opts.fmax ?? 2000;
  const onset = detectOnset(x, sr);
  const size = Math.round(0.04 * sr);
  const hop = Math.round(0.01 * sr);
  const tauMax = Math.ceil(sr / fmin);
  // analyse 60 ms → 700 ms after the onset: past the strike transient, before the tail gets noisy
  const from = onset + Math.round(0.06 * sr);
  const to = Math.min(x.length - size - tauMax - 1, onset + Math.round(0.7 * sr));
  const est: number[] = [];
  for (let s = from; s < to; s += hop) {
    const f = yin(x, s, size, sr, fmin, fmax);
    if (f > 0) est.push(f);
  }
  if (est.length < 3) return null;
  const midis = est.map((f) => 69 + 12 * Math.log2(f / 440)).sort((a, b) => a - b);
  const med = midis[Math.floor(midis.length / 2)];
  const agree = midis.filter((m) => Math.abs(m - med) <= 0.5);
  const midi = agree.reduce((a, b) => a + b, 0) / agree.length;
  const root = Math.round(midi);
  return {
    hz: 440 * Math.pow(2, (midi - 69) / 12),
    midi,
    root,
    cents: Math.round((midi - root) * 100),
    confidence: agree.length / Math.max(1, Math.floor((to - from) / hop)),
    onset,
  };
}

/** Next new strike after `from`: high-passed (2nd difference) 10 ms RMS jumping ≥ 6 dB above the preceding 30 ms.
 * High-passing exposes hammer transients even when they land on top of a ringing earlier note. Returns -1 if none. */
export function detectNextOnset(input: Float32Array, sr: number, from: number, minGapS = 0.08): number {
  const x = new Float32Array(input.length);
  for (let i = 2; i < input.length; i++) x[i] = input[i] - 2 * input[i - 1] + input[i - 2];
  const w = Math.max(1, Math.round(0.01 * sr));
  const rms = (s: number) => {
    let sum = 0;
    for (let i = s; i < s + w && i < x.length; i++) sum += x[i] * x[i];
    return Math.sqrt(sum / w);
  };
  let peak = 0;
  for (let s = from; s < Math.min(x.length, from + Math.round(0.05 * sr)); s += w) peak = Math.max(peak, rms(s));
  for (let s = from + Math.round(minGapS * sr); s + 4 * w < x.length; s += w) {
    const prev = Math.max(rms(s - 3 * w), rms(s - 2 * w), rms(s - w));
    const cur = rms(s);
    if (cur > 2 * prev && cur > 0.05 * peak) return Math.max(from, s - Math.round(0.003 * sr));
  }
  return -1;
}
