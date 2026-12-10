// AudioWorklet processor hosting the FmSynth. Loaded via `?worker&url` from browser.ts.
import { FmSynth } from './dsp.ts';
import { DEFAULT_PATCH, isSamplerPatch, type AnyPatch } from './patch.ts';
import { SamplerSynth, type SamplerSource } from './sampler.ts';

declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

type Msg =
  | { type: 'patch'; patch: AnyPatch; source?: SamplerSource; sourceKey?: string }
  | { type: 'on'; note: number; velocity: number; when?: number }
  | { type: 'off'; note: number; when?: number }
  | { type: 'allOff' }
  | { type: 'panic' };

interface Scheduled { frame: number; msg: Msg }

class SoundbenchProcessor extends AudioWorkletProcessor {
  private synth: FmSynth | SamplerSynth = new FmSynth(sampleRate, DEFAULT_PATCH);
  private patch: AnyPatch = DEFAULT_PATCH;
  private source: SamplerSource | null = null;
  private queue: Scheduled[] = [];

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<Msg>) => {
      const msg = e.data;
      const when = 'when' in msg && msg.when != null ? Math.round(msg.when * sampleRate) : 0;
      if (msg.type === 'panic') {
        this.queue = [];
        this.synth = this.build(this.patch);
        return;
      }
      this.queue.push({ frame: when, msg });
      this.queue.sort((a, b) => a.frame - b.frame);
    };
  }

  private apply(msg: Msg) {
    switch (msg.type) {
      case 'patch': {
        if (msg.source) this.source = msg.source;
        const sameKind = isSamplerPatch(msg.patch) === (this.synth instanceof SamplerSynth);
        const sameSource = !isSamplerPatch(msg.patch) || (this.synth instanceof SamplerSynth && this.synth.getSource() === this.source);
        if (sameKind && sameSource) {
          if (this.synth instanceof SamplerSynth && isSamplerPatch(msg.patch)) this.synth.setParams(msg.patch.params);
          else if (this.synth instanceof FmSynth && !isSamplerPatch(msg.patch)) this.synth.setPatch(msg.patch);
        } else {
          this.synth = this.build(msg.patch);
        }
        this.patch = msg.patch;
        break;
      }
      case 'on': this.synth.noteOn(msg.note, msg.velocity); break;
      case 'off': this.synth.noteOff(msg.note); break;
      case 'allOff': this.synth.allNotesOff(); break;
    }
  }

  private build(patch: AnyPatch): FmSynth | SamplerSynth {
    if (isSamplerPatch(patch)) {
      if (!this.source) return new FmSynth(sampleRate, DEFAULT_PATCH); // source not delivered yet
      return new SamplerSynth(sampleRate, this.source, patch.params);
    }
    return new FmSynth(sampleRate, patch);
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] ?? out[0];
    const n = L.length;
    let pos = 0;
    while (pos < n) {
      while (this.queue.length && this.queue[0].frame <= currentFrame + pos) this.apply(this.queue.shift()!.msg);
      let end = n;
      if (this.queue.length) end = Math.min(n, Math.max(pos + 1, this.queue[0].frame - currentFrame));
      this.synth.process(L, R, pos, end);
      pos = end;
    }
    return true;
  }
}

registerProcessor('soundbench-fm', SoundbenchProcessor);
