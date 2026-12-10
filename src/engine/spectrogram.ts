// Labeled spectrogram PNG (pure TS; uses CompressionStream when available for PNG deflate).

// 5x7 bitmap font, rows top→bottom, 5 bits each (MSB = left).
const FONT: Record<string, number[]> = {
  '0': [14, 17, 19, 21, 25, 17, 14], '1': [4, 12, 4, 4, 4, 4, 14], '2': [14, 17, 1, 2, 4, 8, 31],
  '3': [31, 2, 4, 2, 1, 17, 14], '4': [2, 6, 10, 18, 31, 2, 2], '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [6, 8, 16, 30, 17, 17, 14], '7': [31, 1, 2, 4, 8, 8, 8], '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 2, 12], A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14], D: [28, 18, 17, 17, 17, 18, 28], E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16], G: [14, 17, 16, 23, 17, 17, 15], H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14], J: [7, 2, 2, 2, 2, 18, 12], K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31], M: [17, 27, 21, 21, 17, 17, 17], N: [17, 17, 25, 21, 19, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14], P: [30, 17, 17, 30, 16, 16, 16], Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17], S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14], V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 21, 10],
  X: [17, 17, 10, 4, 10, 17, 17], Y: [17, 17, 17, 10, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31],
  ' ': [0, 0, 0, 0, 0, 0, 0], '.': [0, 0, 0, 0, 0, 12, 12], '-': [0, 0, 0, 31, 0, 0, 0],
  '|': [4, 4, 4, 4, 4, 4, 4], '(': [2, 4, 8, 8, 8, 4, 2], ')': [8, 4, 2, 2, 2, 4, 8],
  ':': [0, 12, 12, 0, 12, 12, 0], '/': [1, 1, 2, 4, 8, 16, 16], ',': [0, 0, 0, 0, 12, 4, 8],
  '+': [0, 4, 4, 31, 4, 4, 0], '=': [0, 0, 31, 0, 31, 0, 0], "'": [4, 4, 8, 0, 0, 0, 0],
};

class Canvas {
  data: Uint8Array;
  readonly w: number;
  readonly h: number;
  constructor(w: number, h: number, bg: number) {
    this.w = w;
    this.h = h;
    this.data = new Uint8Array(w * h * 3).fill(bg);
  }
  px(x: number, y: number, r: number, g: number, b: number) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const o = (y * this.w + x) * 3;
    this.data[o] = r; this.data[o + 1] = g; this.data[o + 2] = b;
  }
  text(x: number, y: number, s: string, scale = 1, c = 0) {
    for (const ch of s.toUpperCase()) {
      const g = FONT[ch] ?? FONT[' '];
      for (let row = 0; row < 7; row++) for (let col = 0; col < 5; col++) {
        if (g[row] & (16 >> col)) {
          for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) this.px(x + col * scale + dx, y + row * scale + dy, c, c, c);
        }
      }
      x += 6 * scale;
    }
  }
  textWidth(s: string, scale = 1) { return s.length * 6 * scale; }
}

function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** Black → deep red → orange → pale yellow (like the test kit's comparison image). */
function heat(v: number): [number, number, number] {
  const x = Math.max(0, Math.min(1, v));
  return [Math.round(255 * Math.min(1, x * 1.6)), Math.round(255 * Math.max(0, Math.min(1, (x - 0.35) * 1.5))), Math.round(255 * Math.max(0, (x - 0.75) * 3))];
}

export interface SpectrogramOptions {
  label?: string;
  width?: number;
  height?: number;
  maxHz?: number;
  dbRange?: number;
}

/** Draws a labeled spectrogram of the mono mix into an RGB canvas. */
export function drawSpectrogram(channels: Float32Array[], sampleRate: number, opts: SpectrogramOptions = {}) {
  const W = opts.width ?? 900, H = opts.height ?? 300;
  const maxHz = opts.maxHz ?? Math.min(12000, sampleRate / 2);
  const dbRange = opts.dbRange ?? 80;
  const left = 54, right = 16, top = 26, bottom = 34;
  const pw = W - left - right, ph = H - top - bottom;
  const cv = new Canvas(W, H, 255);
  const n = channels[0].length;
  const mono = new Float64Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) mono[i] += ch[i] / channels.length;
  const N = 2048;
  const win = new Float64Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  const binMax = Math.floor((maxHz / sampleRate) * N);
  const cols: Float64Array[] = [];
  let gmax = -Infinity;
  for (let x = 0; x < pw; x++) {
    const center = Math.round((x / (pw - 1)) * (n - 1));
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const k = center - N / 2 + i;
      re[i] = k >= 0 && k < n ? mono[k] * win[i] : 0;
    }
    fft(re, im);
    const col = new Float64Array(binMax);
    for (let b = 0; b < binMax; b++) {
      col[b] = 20 * Math.log10(Math.hypot(re[b], im[b]) + 1e-9);
      if (col[b] > gmax) gmax = col[b];
    }
    cols.push(col);
  }
  for (let x = 0; x < pw; x++) {
    for (let y = 0; y < ph; y++) {
      const b = Math.min(binMax - 1, Math.floor(((ph - 1 - y) / ph) * binMax));
      const [r, g, bl] = heat((cols[x][b] - gmax + dbRange) / dbRange);
      cv.px(left + x, top + y, r, g, bl);
    }
  }
  // frame + ticks
  const durS = n / sampleRate;
  for (let x = left - 1; x <= left + pw; x++) { cv.px(x, top - 1, 0, 0, 0); cv.px(x, top + ph, 0, 0, 0); }
  for (let y = top - 1; y <= top + ph; y++) { cv.px(left - 1, y, 0, 0, 0); cv.px(left + pw, y, 0, 0, 0); }
  for (let s = 0; s <= Math.floor(durS + 1e-9); s++) {
    const x = left + Math.round((s / durS) * (pw - 1));
    for (let d = 1; d <= 5; d++) cv.px(x, top + ph + d, 0, 0, 0);
    cv.text(x - 3, top + ph + 8, String(s));
  }
  const kstep = maxHz > 6000 ? 2 : 1;
  for (let k = 0; k * 1000 <= maxHz; k += kstep) {
    const y = top + ph - 1 - Math.round(((k * 1000) / maxHz) * (ph - 1));
    for (let d = 1; d <= 5; d++) cv.px(left - 1 - d, y, 0, 0, 0);
    const s = String(k);
    cv.text(left - 8 - cv.textWidth(s), y - 3, s);
  }
  cv.text(left + pw / 2 - cv.textWidth('TIME (S)') / 2, H - 12, 'time (s)');
  cv.text(4, top + ph / 2 - 3, 'KHZ');
  const title = `${opts.label ? opts.label + ' | ' : ''}0 to ${durS.toFixed(0)} s left to right | 0 to ${(maxHz / 1000).toFixed(0)} kHz bottom to top | ${dbRange} dB range`;
  cv.text(left, 8, title);
  return cv;
}

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; i++) { a = (a + bytes[i]) % 65521; b = (b + a) % 65521; }
  return ((b << 16) | a) >>> 0;
}

async function zlib(raw: Uint8Array): Promise<Uint8Array> {
  const CS = (globalThis as { CompressionStream?: new (f: string) => TransformStream<Uint8Array, Uint8Array> }).CompressionStream;
  if (CS) {
    const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new CS('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  // fallback: stored (uncompressed) deflate blocks
  const blocks = Math.ceil(raw.length / 65535) || 1;
  const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  out[0] = 0x78; out[1] = 0x01;
  let o = 2;
  for (let i = 0; i < blocks; i++) {
    const chunk = raw.subarray(i * 65535, (i + 1) * 65535);
    out[o++] = i === blocks - 1 ? 1 : 0;
    out[o++] = chunk.length & 255; out[o++] = chunk.length >> 8;
    out[o++] = ~chunk.length & 255; out[o++] = (~chunk.length >> 8) & 255;
    out.set(chunk, o); o += chunk.length;
  }
  const ad = adler32(raw);
  out[o++] = ad >>> 24; out[o++] = (ad >>> 16) & 255; out[o++] = (ad >>> 8) & 255; out[o++] = ad & 255;
  return out;
}

export async function encodePng(w: number, h: number, rgb: Uint8Array): Promise<Uint8Array> {
  const raw = new Uint8Array(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) raw.set(rgb.subarray(y * w * 3, (y + 1) * w * 3), y * (w * 3 + 1) + 1);
  const idat = await zlib(raw);
  const chunks: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  const chunk = (type: string, data: Uint8Array) => {
    const c = new Uint8Array(12 + data.length);
    const dv = new DataView(c.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
    c.set(data, 8);
    dv.setUint32(8 + data.length, crc32(c.subarray(4, 8 + data.length)));
    chunks.push(c);
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  chunk('IHDR', ihdr);
  chunk('IDAT', idat);
  chunk('IEND', new Uint8Array(0));
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** Labeled spectrogram PNG of rendered audio. */
export async function renderSpectrogramPng(channels: Float32Array[], sampleRate: number, opts: SpectrogramOptions = {}): Promise<Uint8Array> {
  const cv = drawSpectrogram(channels, sampleRate, opts);
  return encodePng(cv.w, cv.h, cv.data);
}
