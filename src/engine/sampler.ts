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

interface SVoice { note: number; pos: number; step: number; vel: number; att: number; hold: number; rel: number; kr: number; released: boolean; active: boolean }

/** Realtime polyphonic sampler with envelope, tone, reverb (same API shape as FmSynth). Used by the worklet and offline. */
export class SamplerSynth {
  readonly sampleRate: number;
  peak = 0;
  private src: SamplerSource;
  private ins: Float32Array[];
  private len = 0;
  private start0 = 0;
  private tailFade = 1;
  private p!: SamplerParams;
  private ka = 0; private kh = 0; private kr = 0; private g = 0;
  private voices: SVoice[] = [];
  private lpL = new LowPass();
  private lpR = new LowPass();
  private reverb: Reverb;
  private safetyClip: boolean;

  constructor(sampleRate: number, src: SamplerSource, params: SamplerParams, opts: { safetyClip?: boolean } = {}) {
    this.sampleRate = sampleRate;
    this.reverb = new Reverb(sampleRate);
    this.safetyClip = opts.safetyClip ?? true;
    this.src = src;
    this.ins = [];
    this.setSource(src);
    this.setParams(params);
  }

  setSource(src: SamplerSource) {
    this.src = src;
    this.ins = src.channels.length === 1 ? [src.channels[0], src.channels[0]] : src.channels.slice(0, 2);
    this.len = src.end != null && src.end > src.onset ? Math.min(src.end, this.ins[0].length) : this.ins[0].length;
    this.start0 = Math.max(0, src.onset - Math.round(0.002 * src.sampleRate));
    this.tailFade = Math.max(1, Math.round(0.02 * src.sampleRate));
    this.voices = [];
  }

  getSource() { return this.src; }

  setParams(p: SamplerParams) {
    const sr = this.sampleRate;
    this.p = p;
    this.ka = Math.exp(-1 / (p.attack_s * sr));
    this.kh = Math.exp(-1 / (p.hold_decay_s * sr));
    this.kr = Math.exp(-1 / (p.release_s * sr));
    this.lpL.set(p.tone_hz, sr); this.lpR.set(p.tone_hz, sr);
    this.reverb.setSize(p.reverb_size_s);
    this.g = 0.5 * dbToGain(p.gain_db); // sampler master: sources are peak-normalized, so this lands near the FM engine's level
  }

  noteOn(note: number, velocity: number) {
    for (const v of this.voices) if (v.active && v.note === note && !v.released) { v.released = true; v.kr = Math.exp(-1 / (0.006 * this.sampleRate)); }
    this.voices = this.voices.filter((v) => v.active);
    if (this.voices.length >= 32) this.voices.shift();
    this.voices.push({
      note, pos: this.start0, step: Math.pow(2, (note - this.src.rootMidi) / 12) * (this.src.sampleRate / this.sampleRate),
      vel: Math.min(1, Math.max(0, velocity)), att: 1, hold: 1, rel: 1, kr: this.kr, released: false, active: true,
    });
  }

  noteOff(note: number) {
    for (const v of this.voices) if (v.active && v.note === note && !v.released) { v.released = true; v.kr = this.kr; }
  }

  allNotesOff() { for (const v of this.voices) if (v.active && !v.released) { v.released = true; v.kr = this.kr; } }

  activeVoices() { return this.voices.filter((v) => v.active).length; }

  process(L: Float32Array, R: Float32Array, from = 0, to = L.length) {
    L.fill(0, from, to); R.fill(0, from, to);
    const { ins, len, tailFade, ka, kh } = this;
    const hasEnd = this.src.end != null;
    const [xl, xr] = ins;
    for (const v of this.voices) {
      if (!v.active) continue;
      let { pos, att, hold, rel } = v;
      for (let i = from; i < to; i++) {
        const k = Math.floor(pos);
        if (k + 2 >= len || rel < 1e-5) { v.active = false; break; }
        const f = pos - k;
        const tail = hasEnd ? Math.min(1, (len - pos) / tailFade) : 1;
        const env = v.vel * (1 - att) * hold * rel * tail;
        let xm = k > 0 ? xl[k - 1] : xl[k], x0 = xl[k], x1 = xl[k + 1], x2 = xl[k + 2];
        L[i] += env * ((((0.5 * (x2 - xm) + 1.5 * (x0 - x1)) * f + (xm - 2.5 * x0 + 2 * x1 - 0.5 * x2)) * f + 0.5 * (x1 - xm)) * f + x0);
        xm = k > 0 ? xr[k - 1] : xr[k]; x0 = xr[k]; x1 = xr[k + 1]; x2 = xr[k + 2];
        R[i] += env * ((((0.5 * (x2 - xm) + 1.5 * (x0 - x1)) * f + (xm - 2.5 * x0 + 2 * x1 - 0.5 * x2)) * f + 0.5 * (x1 - xm)) * f + x0);
        att *= ka; hold *= kh; if (v.released) rel *= v.kr;
        pos += v.step;
      }
      v.pos = pos; v.att = att; v.hold = hold; v.rel = rel;
    }
    this.lpL.process(L, from, to); this.lpR.process(R, from, to);
    this.reverb.process(L, R, from, to, this.p.reverb_mix);
    const g = this.g;
    let peak = this.peak;
    for (let i = from; i < to; i++) {
      let l = L[i] * g, r = R[i] * g;
      const al = Math.abs(l), ar = Math.abs(r);
      if (al > peak) peak = al;
      if (ar > peak) peak = ar;
      if (this.safetyClip) {
        if (al > 0.9) l = Math.sign(l) * (0.9 + 0.1 * Math.tanh((al - 0.9) / 0.1));
        if (ar > 0.9) r = Math.sign(r) * (0.9 + 0.1 * Math.tanh((ar - 0.9) / 0.1));
      }
      L[i] = l; R[i] = r;
    }
    this.peak = peak;
  }
}

/** Offline render of MIDI events through the sampler (post-effects stereo). */
export function renderSamplerPatch(src: SamplerSource, p: SamplerParams, events: MidiEvent[], opts: { sampleRate: number; durationS: number; safetyClip?: boolean }): Float32Array[] {
  const sr = opts.sampleRate;
  const n = Math.round(opts.durationS * sr);
  const L = new Float32Array(n), R = new Float32Array(n);
  const synth = new SamplerSynth(sr, src, p, { safetyClip: opts.safetyClip ?? false });
  const sorted = [...events].sort((a, b) => a.t - b.t);
  let pos = 0, e = 0;
  while (pos < n) {
    while (e < sorted.length && Math.round(sorted[e].t * sr) <= pos) {
      const ev = sorted[e++];
      if (ev.type === 'on') synth.noteOn(ev.note, ev.velocity); else synth.noteOff(ev.note);
    }
    let end = Math.min(n, pos + 128);
    if (e < sorted.length) end = Math.min(end, Math.max(pos + 1, Math.round(sorted[e].t * sr)));
    synth.process(L, R, pos, end);
    pos = end;
  }
  return [L, R];
}

/** Build a SamplerSource from a v2 patch's source fields and its decoded WAV channels.
 * The note region is peak-normalized to 0.9 (gain capped at +30 dB) so every generated sample plays at a consistent level. */
export function sourceFromPatch(info: { root_midi: number; onset_s: number; end_s: number | null }, channels: Float32Array[], sampleRate: number): SamplerSource {
  const onset = Math.round(info.onset_s * sampleRate);
  const end = info.end_s == null ? undefined : Math.round(info.end_s * sampleRate);
  let peak = 0;
  for (const c of channels) for (let i = onset; i < (end ?? c.length); i++) peak = Math.max(peak, Math.abs(c[i]));
  const g = peak > 0 ? Math.min(0.9 / peak, 31.6) : 1;
  return { channels: channels.map((c) => c.map((x) => x * g)), sampleRate, rootMidi: info.root_midi, onset, end };
}
