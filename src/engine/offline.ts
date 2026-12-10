// Offline rendering + WAV encoding. Pure TS (Node, Deno, browser).
import { FmSynth, type SynthOptions } from './dsp.ts';
import type { Patch } from './patch.ts';
import type { MidiEvent } from './phrase.ts';

export interface RenderOptions extends SynthOptions {
  sampleRate: number;
  durationS: number;
}

export interface RenderResult {
  channels: [Float32Array, Float32Array];
  /** highest absolute sample before the safety clipper */
  peak: number;
}

/** Sample-accurate render of MIDI events through a patch, post-effects stereo. */
export function renderOfflineWithStats(patch: Patch, events: MidiEvent[], opts: RenderOptions): RenderResult {
  const sr = opts.sampleRate;
  const n = Math.round(opts.durationS * sr);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const synth = new FmSynth(sr, patch, opts);
  const sorted = [...events].sort((a, b) => a.t - b.t);
  let pos = 0;
  const BLOCK = 128;
  let e = 0;
  while (pos < n) {
    while (e < sorted.length && Math.round(sorted[e].t * sr) <= pos) {
      const ev = sorted[e++];
      if (ev.type === 'on') synth.noteOn(ev.note, ev.velocity);
      else synth.noteOff(ev.note);
    }
    let end = Math.min(n, pos + BLOCK);
    if (e < sorted.length) end = Math.min(end, Math.max(pos + 1, Math.round(sorted[e].t * sr)));
    synth.process(L, R, pos, end);
    pos = end;
  }
  return { channels: [L, R], peak: synth.peak };
}

export function renderOffline(patch: Patch, events: MidiEvent[], opts: RenderOptions): Float32Array[] {
  return renderOfflineWithStats(patch, events, opts).channels;
}

/** 16-bit PCM WAV (interleaved), TPDF-dithered. */
export function encodeWav(channels: Float32Array[], sampleRate: number): ArrayBuffer {
  const nch = channels.length;
  const frames = channels[0].length;
  const bytes = 44 + frames * nch * 2;
  const buf = new ArrayBuffer(bytes);
  const dv = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); dv.setUint32(4, bytes - 8, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, nch, true);
  dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * nch * 2, true);
  dv.setUint16(32, nch * 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, frames * nch * 2, true);
  let o = 44;
  let seed = 22222;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      const x = Math.max(-1, Math.min(1, channels[c][i]));
      const v = Math.round(x * 32767 + (rnd() - rnd()));
      dv.setInt16(o, Math.max(-32768, Math.min(32767, v)), true);
      o += 2;
    }
  }
  return buf;
}

/** Decode a 16-bit PCM WAV produced by encodeWav (or any 16-bit PCM WAV). */
export function decodeWav(buf: ArrayBuffer): { sampleRate: number; channels: Float32Array[] } {
  const dv = new DataView(buf);
  let o = 12;
  let nch = 1, sr = 44100, bits = 16;
  while (o + 8 <= dv.byteLength) {
    const id = String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
    const size = dv.getUint32(o + 4, true);
    if (id === 'fmt ') {
      nch = dv.getUint16(o + 10, true);
      sr = dv.getUint32(o + 12, true);
      bits = dv.getUint16(o + 22, true);
    } else if (id === 'data') {
      if (bits !== 16) throw new Error('only 16-bit PCM supported');
      const frames = Math.floor(size / (2 * nch));
      const ch = Array.from({ length: nch }, () => new Float32Array(frames));
      for (let i = 0; i < frames; i++) for (let c = 0; c < nch; c++) ch[c][i] = dv.getInt16(o + 8 + (i * nch + c) * 2, true) / 32768;
      return { sampleRate: sr, channels: ch };
    }
    o += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}
