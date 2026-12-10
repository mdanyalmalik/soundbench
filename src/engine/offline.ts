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

/** Decode a PCM (16/24/32-bit int) or IEEE-float (32/64-bit) WAV, incl. WAVE_FORMAT_EXTENSIBLE. */
export function decodeWav(buf: ArrayBuffer): { sampleRate: number; channels: Float32Array[] } {
  const dv = new DataView(buf);
  const tag = (o: number) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let o = 12;
  let nch = 1, sr = 44100, bits = 16, fmt = 1;
  while (o + 8 <= dv.byteLength) {
    const id = tag(o);
    let size = dv.getUint32(o + 4, true);
    if (id === 'fmt ') {
      fmt = dv.getUint16(o + 8, true);
      nch = dv.getUint16(o + 10, true);
      sr = dv.getUint32(o + 12, true);
      bits = dv.getUint16(o + 22, true);
      if (fmt === 0xfffe && size >= 40) fmt = dv.getUint16(o + 32, true); // sub-format GUID's first 2 bytes
    } else if (id === 'data') {
      if (size === 0 || size === 0xffffffff || o + 8 + size > dv.byteLength) size = dv.byteLength - o - 8; // streamed WAVs
      const bps = bits / 8;
      const frames = Math.floor(size / (bps * nch));
      const ch = Array.from({ length: nch }, () => new Float32Array(frames));
      const base = o + 8;
      for (let i = 0; i < frames; i++) for (let c = 0; c < nch; c++) {
        const q = base + (i * nch + c) * bps;
        let v: number;
        if (fmt === 3) v = bits === 64 ? dv.getFloat64(q, true) : dv.getFloat32(q, true);
        else if (bits === 16) v = dv.getInt16(q, true) / 32768;
        else if (bits === 24) v = ((dv.getUint8(q) | (dv.getUint8(q + 1) << 8) | (dv.getInt8(q + 2) << 16))) / 8388608;
        else if (bits === 32) v = dv.getInt32(q, true) / 2147483648;
        else if (bits === 8) v = (dv.getUint8(q) - 128) / 128;
        else throw new Error(`unsupported WAV: format ${fmt}, ${bits}-bit`);
        ch[c][i] = v;
      }
      return { sampleRate: sr, channels: ch };
    }
    o += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

// ---- Either engine ----
import { isSamplerPatch, type AnyPatch, type SamplerPatch } from './patch.ts';
import { renderSamplerPatch, sourceFromPatch, type SamplerSource } from './sampler.ts';

/** Decode a v2 patch's sample WAV into a ready SamplerSource. */
export function loadSampleSource(patch: SamplerPatch, wav: ArrayBuffer): SamplerSource {
  const { channels, sampleRate } = decodeWav(wav);
  return sourceFromPatch(patch.source, channels, sampleRate);
}

/** Offline render for either engine. Sampler patches need their decoded source. */
export function renderPatch(patch: AnyPatch, events: MidiEvent[], opts: RenderOptions, source?: SamplerSource): Float32Array[] {
  if (isSamplerPatch(patch)) {
    if (!source) throw new Error('sampler patch needs its SamplerSource (loadSampleSource)');
    return renderSamplerPatch(source, patch.params, events, opts);
  }
  return renderOffline(patch, events, opts);
}
