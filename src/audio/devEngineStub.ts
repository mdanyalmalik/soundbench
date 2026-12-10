// TEMPORARY stand-in for the engine's browser SynthEngine (src/engine is owned by the main
// agent) so the app runs before src/engine/index.ts lands. Simple Web Audio FM voice.
// Delete this file once src/engine/index.ts exists and engineAdapter re-exports it.
import { DEFAULT_PATCH, type Patch } from '../engine/patch.ts';

const mtof = (n: number) => 440 * Math.pow(2, (n - 69) / 12);

type Voice = { osc: OscillatorNode; mod: OscillatorNode; amp: GainNode; modGain: GainNode };

export class SynthEngine {
  readonly output: GainNode;
  private filter: BiquadFilterNode;
  private patch: Patch = DEFAULT_PATCH;
  private voices = new Map<number, Voice>();

  private constructor(private ctx: AudioContext) {
    this.output = ctx.createGain();
    this.filter = ctx.createBiquadFilter();
    this.filter.type = 'lowpass';
    this.filter.connect(this.output);
    this.setPatch(DEFAULT_PATCH);
  }

  static async create(ctx: AudioContext) {
    return new SynthEngine(ctx);
  }

  setPatch(p: Patch) {
    this.patch = p;
    this.filter.frequency.value = p.params.tone_hz;
    this.output.gain.value = Math.pow(10, p.params.gain_db / 20) * 0.3;
  }

  noteOn(note: number, velocity: number, when?: number) {
    const t = when ?? this.ctx.currentTime;
    this.noteOff(note, t);
    const P = this.patch.params;
    const f = mtof(note);
    const osc = this.ctx.createOscillator();
    const mod = this.ctx.createOscillator();
    const modGain = this.ctx.createGain();
    const amp = this.ctx.createGain();
    osc.frequency.value = f;
    mod.frequency.value = f * P.fm_ratio;
    const peak = f * (P.fm_index * (1 + P.velocity_to_brightness * (velocity - 1)) + 0.2);
    modGain.gain.setValueAtTime(peak, t);
    modGain.gain.setTargetAtTime(f * 0.2, t, P.strike_decay_s);
    mod.connect(modGain).connect(osc.frequency);
    amp.gain.setValueAtTime(0, t);
    amp.gain.setTargetAtTime(velocity, t, P.attack_s);
    amp.gain.setTargetAtTime(0, t + P.attack_s * 3, P.body_decay_s);
    osc.connect(amp).connect(this.filter);
    osc.start(t);
    mod.start(t);
    this.voices.set(note, { osc, mod, amp, modGain });
  }

  noteOff(note: number, when?: number) {
    const v = this.voices.get(note);
    if (!v) return;
    const t = when ?? this.ctx.currentTime;
    const r = this.patch.params.release_s;
    v.amp.gain.cancelScheduledValues(t);
    v.amp.gain.setTargetAtTime(0, t, r);
    v.osc.stop(t + r * 6);
    v.mod.stop(t + r * 6);
    this.voices.delete(note);
  }

  allNotesOff() {
    for (const n of [...this.voices.keys()]) this.noteOff(n);
  }
}
