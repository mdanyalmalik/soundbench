// soundbench-fm/1 DSP. Pure TS (no DOM/Node APIs): runs in the AudioWorklet, Node and Deno.
import type { Patch } from './patch.ts';

const TAU = Math.PI * 2;
const INV_TAU = 1 / TAU;
const TABLE_BITS = 12;
const TABLE_SIZE = 1 << TABLE_BITS;
const TABLE_MASK = TABLE_SIZE - 1;
const SINE = new Float32Array(TABLE_SIZE + 1);
for (let i = 0; i <= TABLE_SIZE; i++) SINE[i] = Math.sin((TAU * i) / TABLE_SIZE);

/** Sine of a phase given in cycles (any real), linear-interpolated table lookup. */
function sinc(phase: number): number {
  const x = (phase - Math.floor(phase)) * TABLE_SIZE;
  const i = x | 0;
  const f = x - i;
  const a = SINE[i & TABLE_MASK];
  return a + (SINE[(i & TABLE_MASK) + 1] - a) * f;
}

const MASTER = 0.28; // fixed playback gain shared with the audio test kit
const MAX_VOICES = 32;
const SILENT = 1e-5;
const STEAL_FADE_S = 0.006;

export const dbToGain = (db: number) => Math.pow(10, db / 20);
export const midiToHz = (n: number) => 440 * Math.pow(2, (n - 69) / 12);

class Voice {
  note = -1;
  active = false;
  released = false;
  age = 0;
  // oscillator phases (cycles) and increments (cycles/sample)
  private pc1 = 0; private pc2 = 0; private pm1 = 0; private pm2 = 0;
  private ic1 = 0; private ic2 = 0; private im1 = 0; private im2 = 0;
  // multiplicative envelope state
  private attackRem = 1; private ka = 0;
  private body = 1; private kb = 0;
  private rel = 1; private kr = 1; private krelease = 1;
  private idx = 0; private ks = 0; private idxCap = 0;
  private amp = 0;
  private wNear = 0.6; private wFar = 0.4;

  start(note: number, velocity: number, p: Patch['params'], sr: number) {
    const f = midiToHz(note);
    const det = Math.pow(2, p.detune_cents / 2400);
    this.note = note;
    this.active = true;
    this.released = false;
    this.age = 0;
    this.pc1 = this.pc2 = this.pm1 = this.pm2 = 0;
    this.ic1 = (f * det) / sr;
    this.ic2 = f / det / sr;
    this.im1 = this.ic1 * p.fm_ratio;
    this.im2 = this.ic2 * p.fm_ratio;
    this.attackRem = 1;
    this.ka = Math.exp(-1 / (p.attack_s * sr));
    // Mild key tracking: high notes ring shorter, like real tines (±~40% over the keyboard).
    const track = Math.min(1.6, Math.max(0.55, Math.pow(261.63 / f, 0.3)));
    this.body = 1;
    this.kb = Math.exp(-1 / (p.body_decay_s * track * sr));
    this.rel = 1;
    this.kr = 1;
    this.krelease = Math.exp(-1 / (p.release_s * sr));
    const v = Math.min(1, Math.max(0, velocity));
    const touch = 1 - p.velocity_to_brightness + p.velocity_to_brightness * v;
    // Carson-rule cap keeps FM sidebands below ~0.45·sr (no audible aliasing on high notes).
    this.idxCap = Math.max(0, (0.45 * sr - f) / (f * p.fm_ratio) - 1);
    this.idx = Math.min(p.fm_index * touch, this.idxCap);
    this.ks = Math.exp(-1 / (p.strike_decay_s * sr));
    this.amp = v;
    const spread = Math.min(1, p.detune_cents / 8);
    this.wNear = 0.5 + 0.15 * spread;
    this.wFar = 0.5 - 0.15 * spread;
  }

  release() {
    if (!this.active || this.released) return;
    this.released = true;
    this.kr = this.krelease;
  }

  steal(sr: number) {
    this.released = true;
    this.kr = Math.min(this.kr, Math.exp(-1 / (STEAL_FADE_S * sr)));
  }

  level() {
    return this.amp * this.body * this.rel;
  }

  render(L: Float32Array, R: Float32Array, from: number, to: number) {
    let { pc1, pc2, pm1, pm2, attackRem, body, rel, idx } = this;
    const { ic1, ic2, im1, im2, ka, kb, kr, ks, amp, wNear, wFar } = this;
    for (let i = from; i < to; i++) {
      const env = amp * (1 - attackRem) * body * rel;
      // phase modulation; idx is in radians, phases in cycles, so divide by 2π
      const s1 = sinc(pc1 + idx * sinc(pm1) * INV_TAU);
      const s2 = sinc(pc2 + idx * sinc(pm2) * INV_TAU);
      L[i] += env * (wNear * s1 + wFar * s2);
      R[i] += env * (wFar * s1 + wNear * s2);
      pc1 += ic1; pc2 += ic2; pm1 += im1; pm2 += im2;
      attackRem *= ka; body *= kb; rel *= kr; idx *= ks;
    }
    // keep phases small to preserve float precision
    this.pc1 = pc1 - Math.floor(pc1); this.pc2 = pc2 - Math.floor(pc2);
    this.pm1 = pm1 - Math.floor(pm1); this.pm2 = pm2 - Math.floor(pm2);
    this.attackRem = attackRem; this.body = body; this.rel = rel; this.idx = idx;
    this.age += to - from;
    if (this.level() < SILENT && (this.released || body < SILENT)) this.active = false;
  }
}

/** 2-pole Butterworth low-pass (RBJ biquad), one per channel. */
export class LowPass {
  private b0 = 1; private b1 = 0; private b2 = 0; private a1 = 0; private a2 = 0;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  set(hz: number, sr: number) {
    const w = (TAU * Math.min(hz, 0.45 * sr)) / sr;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    this.b0 = (1 - cos) / 2 / a0;
    this.b1 = (1 - cos) / a0;
    this.b2 = this.b0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
  }
  process(buf: Float32Array, from: number, to: number) {
    let { x1, x2, y1, y2 } = this;
    const { b0, b1, b2, a1, a2 } = this;
    for (let i = from; i < to; i++) {
      const x = buf[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      buf[i] = y;
    }
    // flush denormals
    if (Math.abs(y1) < 1e-20) y1 = 0;
    if (Math.abs(y2) < 1e-20) y2 = 0;
    this.x1 = x1; this.x2 = x2; this.y1 = y1; this.y2 = y2;
  }
}

/** 8-line feedback delay network reverb with in-loop damping and stereo decorrelated outputs. */
export class Reverb {
  private static readonly MS = [29.7, 37.1, 41.1, 43.7, 53.3, 59.9, 67.7, 73.1];
  private lines: Float32Array[];
  private pos: Int32Array;
  private gains = new Float64Array(8);
  private damp = new Float64Array(8);
  private pre: Float32Array;
  private prePos = 0;
  private dampCoef: number;
  private sr: number;
  constructor(sr: number) {
    this.sr = sr;
    this.lines = Reverb.MS.map((ms) => new Float32Array(Math.round((ms / 1000) * sr)));
    this.pos = new Int32Array(8);
    this.pre = new Float32Array(Math.round(0.014 * sr));
    this.dampCoef = Math.exp((-TAU * 6500) / sr); // gentle HF loss in the tail
  }
  setSize(rt60: number) {
    for (let i = 0; i < 8; i++) {
      this.gains[i] = Math.pow(10, (-3 * this.lines[i].length) / (rt60 * this.sr));
    }
  }
  /** Adds `mix` of reverberated (L+R)/2 into L/R; dry is attenuated slightly as mix rises. */
  process(L: Float32Array, R: Float32Array, from: number, to: number, mix: number) {
    if (mix <= 0) return;
    const v = new Float64Array(8);
    const dry = 1 - 0.5 * mix;
    const wet = mix * 0.55;
    const { lines, pos, gains, damp, pre, dampCoef } = this;
    for (let n = from; n < to; n++) {
      const input = pre[this.prePos];
      pre[this.prePos] = 0.5 * (L[n] + R[n]);
      if (++this.prePos >= pre.length) this.prePos = 0;
      for (let i = 0; i < 8; i++) v[i] = lines[i][pos[i]];
      // Hadamard 8 (fast Walsh-Hadamard), normalized
      for (let h = 1; h < 8; h <<= 1) {
        for (let i = 0; i < 8; i += h << 1) {
          for (let j = i; j < i + h; j++) {
            const a = v[j], b = v[j + h];
            v[j] = a + b; v[j + h] = a - b;
          }
        }
      }
      let outL = 0, outR = 0;
      for (let i = 0; i < 8; i++) {
        const y = v[i] * 0.35355339059327373; // 1/sqrt(8)
        damp[i] = y + (damp[i] - y) * dampCoef;
        const d = damp[i] * gains[i];
        lines[i][pos[i]] = d + (i & 1 ? -input : input) * 0.5;
        if (++pos[i] >= lines[i].length) pos[i] = 0;
        if (i & 1) outR += d; else outL += d;
      }
      L[n] = L[n] * dry + outL * wet;
      R[n] = R[n] * dry + outR * wet;
    }
    for (let i = 0; i < 8; i++) if (Math.abs(damp[i]) < 1e-20) damp[i] = 0;
  }
}

export interface SynthOptions {
  /** Soft-saturate peaks above ~0.9 FS (on for live play; audition turns it off and checks headroom). */
  safetyClip?: boolean;
}

/** Polyphonic soundbench-fm/1 synth. Call noteOn/noteOff between process() blocks. */
export class FmSynth {
  private voices: Voice[] = Array.from({ length: MAX_VOICES }, () => new Voice());
  private lpL = new LowPass();
  private lpR = new LowPass();
  private reverb: Reverb;
  private tremPhase = 0;
  private patch!: Patch;
  private gain = 1;
  private safetyClip: boolean;
  peak = 0;
  readonly sampleRate: number;

  constructor(sampleRate: number, patch: Patch, opts: SynthOptions = {}) {
    this.sampleRate = sampleRate;
    this.reverb = new Reverb(sampleRate);
    this.safetyClip = opts.safetyClip ?? true;
    this.setPatch(patch);
  }

  getPatch(): Patch {
    return this.patch;
  }

  setPatch(patch: Patch) {
    this.patch = patch;
    const p = patch.params;
    this.lpL.set(p.tone_hz, this.sampleRate);
    this.lpR.set(p.tone_hz, this.sampleRate);
    this.reverb.setSize(p.reverb_size_s);
    this.gain = MASTER * dbToGain(p.gain_db);
  }

  noteOn(note: number, velocity: number) {
    // Retrigger: damp any voice already holding this note.
    for (const v of this.voices) if (v.active && v.note === note) v.steal(this.sampleRate);
    let voice = this.voices.find((v) => !v.active);
    if (!voice) {
      // steal the quietest voice (prefer released ones)
      voice = this.voices.reduce((a, b) =>
        (b.released ? 0.5 : 1) * b.level() < (a.released ? 0.5 : 1) * a.level() ? b : a);
    }
    voice.start(note, velocity, this.patch.params, this.sampleRate);
  }

  noteOff(note: number) {
    for (const v of this.voices) if (v.active && v.note === note && !v.released) v.release();
  }

  allNotesOff() {
    for (const v of this.voices) if (v.active) v.release();
  }

  activeVoices() {
    return this.voices.filter((v) => v.active).length;
  }

  /** Renders samples [from, to) into L/R (overwrites). */
  process(L: Float32Array, R: Float32Array, from = 0, to = L.length) {
    L.fill(0, from, to);
    R.fill(0, from, to);
    for (const v of this.voices) if (v.active) v.render(L, R, from, to);
    const p = this.patch.params;
    this.lpL.process(L, from, to);
    this.lpR.process(R, from, to);
    if (p.tremolo_depth > 0) {
      const inc = p.tremolo_rate_hz / this.sampleRate;
      const d = p.tremolo_depth;
      let ph = this.tremPhase;
      for (let i = from; i < to; i++) {
        const m = 0.5 + 0.5 * sinc(ph);
        L[i] *= 1 - d * m;
        R[i] *= 1 - d * (1 - m);
        ph += inc;
      }
      this.tremPhase = ph - Math.floor(ph);
    }
    this.reverb.process(L, R, from, to, p.reverb_mix);
    const g = this.gain;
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

