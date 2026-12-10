// AudioWorklet processor hosting the FmSynth. Loaded via `?worker&url` from browser.ts.
import { FmSynth } from './dsp.ts';
import { DEFAULT_PATCH, type Patch } from './patch.ts';

declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

type Msg =
  | { type: 'patch'; patch: Patch }
  | { type: 'on'; note: number; velocity: number; when?: number }
  | { type: 'off'; note: number; when?: number }
  | { type: 'allOff' }
  | { type: 'panic' };

interface Scheduled { frame: number; msg: Msg }

class SoundbenchProcessor extends AudioWorkletProcessor {
  private synth = new FmSynth(sampleRate, DEFAULT_PATCH);
  private queue: Scheduled[] = [];

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<Msg>) => {
      const msg = e.data;
      const when = 'when' in msg && msg.when != null ? Math.round(msg.when * sampleRate) : 0;
      if (msg.type === 'panic') {
        this.queue = [];
        this.synth = new FmSynth(sampleRate, this.synth.getPatch());
        return;
      }
      this.queue.push({ frame: when, msg });
      this.queue.sort((a, b) => a.frame - b.frame);
    };
  }

  private apply(msg: Msg) {
    switch (msg.type) {
      case 'patch': this.synth.setPatch(msg.patch); break;
      case 'on': this.synth.noteOn(msg.note, msg.velocity); break;
      case 'off': this.synth.noteOff(msg.note); break;
      case 'allOff': this.synth.allNotesOff(); break;
    }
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
