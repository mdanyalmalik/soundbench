// node audition/render.ts patch.json out.wav [out.png] [label]
import { readFileSync, writeFileSync } from 'node:fs';
import { migratePatch } from '../src/engine/patch.ts';
import { REFERENCE_PHRASE, REFERENCE_PHRASE_DURATION_S } from '../src/engine/phrase.ts';
import { renderOfflineWithStats, encodeWav } from '../src/engine/offline.ts';
import { renderSpectrogramPng } from '../src/engine/spectrogram.ts';

const [, , src, wavOut, pngOut, label] = process.argv;
const patch = migratePatch(JSON.parse(readFileSync(src, 'utf8')));
const SR = 48000;
const t0 = performance.now();
const { channels, peak } = renderOfflineWithStats(patch, REFERENCE_PHRASE, { sampleRate: SR, durationS: REFERENCE_PHRASE_DURATION_S, safetyClip: false });
const ms = performance.now() - t0;
writeFileSync(wavOut, Buffer.from(encodeWav(channels, SR)));
if (pngOut) writeFileSync(pngOut, await renderSpectrogramPng(channels, SR, { label: label ?? 'CURRENT' }));
console.log(JSON.stringify({ peak: +peak.toFixed(4), render_ms: Math.round(ms) }));
