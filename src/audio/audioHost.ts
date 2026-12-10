import { SynthEngine, isSamplerPatch, type AnyPatch, type MidiEvent, type SamplerSource } from './engineAdapter';

// Recorder tap: an AudioWorklet that copies the engine's post-effects output into Float32
// chunks while armed. Raw PCM (not MediaRecorder/Opus) so the WAV export is lossless.
const RECORDER_WORKLET = `
class SbRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.armed = false; this.startAt = 0; this.buf = [[], []]; this.len = 0;
    this.port.onmessage = (e) => {
      if (e.data.cmd === 'start') { this.armed = true; this.startAt = e.data.at; this.buf = [[], []]; this.len = 0; }
      if (e.data.cmd === 'stop') { this.armed = false; this.flush(true); }
    };
  }
  flush(done) {
    const out = this.buf.map((parts) => {
      const a = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0; for (const p of parts) { a.set(p, o); o += p.length; }
      return a;
    });
    this.buf = [[], []]; this.len = 0;
    this.port.postMessage({ done, channels: out }, out.map((c) => c.buffer));
  }
  process(inputs) {
    if (this.armed && currentTime >= this.startAt) {
      const input = inputs[0];
      const l = input[0] || new Float32Array(128);
      const r = input[1] || l;
      this.buf[0].push(l.slice()); this.buf[1].push(r.slice()); this.len += l.length;
      if (this.len >= 16384) this.flush(false);
    }
    return true;
  }
}
registerProcessor('sb-recorder', SbRecorder);
`;

export type RecordedAudio = { channels: Float32Array[]; sampleRate: number };

/** Owns the AudioContext, the engine, the recorder tap and a lookahead MIDI scheduler. */
export class AudioHost {
  private recorder!: AudioWorkletNode;
  private chunks: Float32Array[][] = [];
  private onRecordDone: ((a: RecordedAudio) => void) | null = null;
  private schedTimer: number | null = null;
  private recordStart = 0;

  private constructor(
    readonly ctx: AudioContext,
    readonly engine: SynthEngine,
  ) {}

  static async create(): Promise<AudioHost> {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    const engine = await SynthEngine.create(ctx);
    const host = new AudioHost(ctx, engine);
    const url = URL.createObjectURL(new Blob([RECORDER_WORKLET], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    host.recorder = new AudioWorkletNode(ctx, 'sb-recorder', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: 'explicit',
    });
    // Keep the tap in the pulled graph via a silent path to the destination.
    const silent = ctx.createGain();
    silent.gain.value = 0;
    host.recorder.connect(silent).connect(ctx.destination);
    engine.output.connect(ctx.destination);
    engine.output.connect(host.recorder);
    host.recorder.port.onmessage = (e: MessageEvent<{ done: boolean; channels: Float32Array[] }>) => {
      host.chunks.push(e.data.channels);
      if (e.data.done && host.onRecordDone) {
        const n = host.chunks.reduce((s, c) => s + c[0].length, 0);
        const channels = [0, 1].map((ch) => {
          const a = new Float32Array(n);
          let o = 0;
          for (const c of host.chunks) {
            a.set(c[ch], o);
            o += c[ch].length;
          }
          return a;
        });
        host.chunks = [];
        host.onRecordDone({ channels, sampleRate: ctx.sampleRate });
        host.onRecordDone = null;
      }
    };
    return host;
  }

  resume() {
    if (this.ctx.state !== 'running') void this.ctx.resume();
  }

  now() {
    return this.ctx.currentTime;
  }

  /** Sampler patches without their decoded source are skipped (the previous patch stays) until it loads. */
  setPatch(p: AnyPatch, source?: SamplerSource) {
    if (isSamplerPatch(p) && !source) return;
    this.engine.setPatch(p, source);
  }

  /** Arms the tap; returns the AudioContext time that is t=0 for recorded MIDI. */
  startRecording(): number {
    this.resume();
    this.chunks = [];
    this.recordStart = this.ctx.currentTime + 0.02;
    this.recorder.port.postMessage({ cmd: 'start', at: this.recordStart });
    return this.recordStart;
  }

  /** Stops after letting release tails ring out for `tailS` seconds. */
  stopRecording(tailS = 0): Promise<RecordedAudio> {
    return new Promise((resolve) => {
      this.onRecordDone = resolve;
      window.setTimeout(() => this.recorder.port.postMessage({ cmd: 'stop' }), tailS * 1000);
    });
  }

  /**
   * Plays MIDI events through `patch` with a 25 ms / 150 ms lookahead scheduler.
   * Returns the context time at which t=0 sounds.
   */
  play(events: MidiEvent[], patch: AnyPatch, onEnd: () => void, durationS?: number, source?: SamplerSource): number {
    this.stop();
    this.resume();
    this.setPatch(patch, source);
    const sorted = [...events].sort((a, b) => a.t - b.t);
    const t0 = this.ctx.currentTime + 0.08;
    const end = durationS ?? (sorted.length ? sorted[sorted.length - 1].t + 1.5 : 0);
    let i = 0;
    const tick = () => {
      const horizon = this.ctx.currentTime + 0.15;
      while (i < sorted.length && t0 + sorted[i].t < horizon) {
        const e = sorted[i++];
        if (e.type === 'on') this.engine.noteOn(e.note, e.velocity, t0 + e.t);
        else this.engine.noteOff(e.note, t0 + e.t);
      }
      if (this.ctx.currentTime > t0 + end) {
        this.stop();
        onEnd();
      }
    };
    tick();
    this.schedTimer = window.setInterval(tick, 25);
    return t0;
  }

  stop() {
    if (this.schedTimer !== null) {
      window.clearInterval(this.schedTimer);
      this.schedTimer = null;
      // panic() also drops note events already queued with a future `when` by the lookahead.
      this.engine.panic();
    }
  }
}

/** Min/max peaks per column for waveform drawing. */
export function computePeaks(channels: Float32Array[], columns: number): Float32Array {
  const src = channels[0];
  const other = channels[1] ?? src;
  const out = new Float32Array(columns * 2);
  const per = src.length / columns;
  for (let c = 0; c < columns; c++) {
    let lo = 0;
    let hi = 0;
    const a = Math.floor(c * per);
    const b = Math.min(src.length, Math.floor((c + 1) * per));
    for (let i = a; i < b; i++) {
      const v = (src[i] + other[i]) * 0.5;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    out[c * 2] = lo;
    out[c * 2 + 1] = hi;
  }
  return out;
}
