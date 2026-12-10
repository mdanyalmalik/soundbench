// Browser-side SynthEngine: wraps the AudioWorklet. Its `output` is post-effects audio.
import workletUrl from './worklet.ts?worker&url';
import { isSamplerPatch, type AnyPatch } from './patch.ts';
import type { SamplerSource } from './sampler.ts';

const loaded = new WeakSet<BaseAudioContext>();

export class SynthEngine {
  readonly output: AudioNode;
  readonly ctx: BaseAudioContext;
  private node: AudioWorkletNode;
  private constructor(ctx: BaseAudioContext, node: AudioWorkletNode) {
    this.ctx = ctx;
    this.node = node;
    this.output = node;
  }

  static async create(ctx: BaseAudioContext, patch?: AnyPatch, source?: SamplerSource): Promise<SynthEngine> {
    if (!loaded.has(ctx)) {
      await ctx.audioWorklet.addModule(workletUrl);
      loaded.add(ctx);
    }
    const node = new AudioWorkletNode(ctx, 'soundbench-fm', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    const engine = new SynthEngine(ctx, node);
    if (patch) engine.setPatch(patch, source);
    return engine;
  }

  private sentSource: SamplerSource | null = null;

  /** Sampler (v2) patches need their decoded source (loadSampleSource); it is sent to the worklet once per source. */
  setPatch(patch: AnyPatch, source?: SamplerSource) {
    if (isSamplerPatch(patch)) {
      if (!source) throw new Error('sampler patch needs its SamplerSource');
      const fresh = source !== this.sentSource;
      this.node.port.postMessage({ type: 'patch', patch, source: fresh ? source : undefined, sourceKey: patch.source.sample_path });
      this.sentSource = source;
    } else {
      this.node.port.postMessage({ type: 'patch', patch });
    }
  }

  /** velocity 0–1; `when` in AudioContext seconds (default: now). */
  noteOn(note: number, velocity: number, when?: number) {
    this.node.port.postMessage({ type: 'on', note, velocity, when });
  }

  noteOff(note: number, when?: number) {
    this.node.port.postMessage({ type: 'off', note, when });
  }

  allNotesOff() {
    this.node.port.postMessage({ type: 'allOff' });
  }

  /** Immediately silence everything and drop scheduled events. */
  panic() {
    this.node.port.postMessage({ type: 'panic' });
  }

  disconnect() {
    this.node.disconnect();
  }
}
