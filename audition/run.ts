// Audition runner.
//   node audition/run.ts kit   <kitDir> [gemini,astra,qwen]
//   node audition/run.ts piano [gemini,astra,qwen]
//   node audition/run.ts blind            -> loudness-match + blind-label the piano runs into audition/out/blind
// Results append to audition/out/results.jsonl (gitignored). Only real model calls are recorded.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { CALLERS, loadEnv, parseJson, type Media, type ModelResult, type ProviderName } from './models.ts';
import { patchFromModel, changedParams, type Patch } from '../src/engine/patch.ts';
import { REFERENCE_PHRASE, REFERENCE_PHRASE_DURATION_S } from '../src/engine/phrase.ts';
import { renderOfflineWithStats, encodeWav, decodeWav } from '../src/engine/offline.ts';
import { detectPitch, detectNextOnset, toMono } from '../src/engine/pitch.ts';
import { renderSampler } from '../src/engine/sampler.ts';
import { renderSpectrogramPng } from '../src/engine/spectrogram.ts';
import { SYSTEM_PROMPT, buildGeneratePrompt, buildRefinePrompt } from '../src/engine/prompts.ts';

loadEnv();
const OUT = 'audition/out';
mkdirSync(OUT, { recursive: true });
const RESULTS = join(OUT, 'results.jsonl');
const SR = 48000;
/** Prompt sets: same letters (blind mapping) across sets so entries can be compared across prompts. */
export const SETS: Record<string, { brief: string; instruction: string }> = {
  '1': { brief: 'glassy electric piano', instruction: 'keep the strike, shorten the ringing' },
  '2': { brief: 'warm felt piano for late-night lo-fi', instruction: 'brighter and more present, less muffled' },
  '3': { brief: 'shimmering bell-like mallet keys', instruction: 'softer attack, longer sustain' },
};
const SET = process.env.SET ?? '1';
if (!SETS[SET]) throw new Error(`unknown SET ${SET}`);
const { brief: BRIEF, instruction: INSTRUCTION } = SETS[SET];
const SET_DIR = join(OUT, 'sets', SET);
/** feedback media per model, per the brief */
const FEEDBACK: Record<ProviderName, 'audio' | 'spectrogram'> = { gemini: 'audio', astra: 'spectrogram', qwen: 'audio' };

const log = (rec: Record<string, unknown>) => appendFileSync(RESULTS, JSON.stringify({ at: new Date().toISOString(), ...(rec.experiment === 'piano' ? { set: SET, brief: BRIEF, instruction: INSTRUCTION } : {}), ...rec }) + '\n');

function render(patch: Patch) {
  return renderOfflineWithStats(patch, REFERENCE_PHRASE, { sampleRate: SR, durationS: REFERENCE_PHRASE_DURATION_S, safetyClip: false });
}
/** Model feedback is rendered at 24 kHz to keep requests small (same phrase, same patch). */
function feedbackWav(patch: Patch) {
  const fsr = 24000;
  const { channels } = renderOfflineWithStats(patch, REFERENCE_PHRASE, { sampleRate: fsr, durationS: REFERENCE_PHRASE_DURATION_S, safetyClip: false });
  return new Uint8Array(encodeWav(channels, fsr));
}

async function call(p: ProviderName, system: string, text: string, media?: Media[]): Promise<{ res?: ModelResult; error?: string }> {
  try {
    return { res: await CALLERS[p]({ system, text, media }) };
  } catch (e) {
    return { error: String((e as Error).message ?? e) };
  }
}

async function kit(dir: string, providers: ProviderName[], trials = Number(process.env.TRIALS ?? 3)) {
  const prompt = readFileSync(join(dir, 'prompt.txt'), 'utf8');
  const patchJson = readFileSync(join(dir, 'patch.json'), 'utf8');
  const text = `${prompt.trim()}\n\npatch.json (CURRENT):\n${patchJson.trim()}`;
  const system = 'You are a sound designer.';
  for (const p of providers) for (let trial = 1; trial <= trials; trial++) {
    const media: Media[] = p === 'astra'
      ? [{ kind: 'image', png: new Uint8Array(readFileSync(join(dir, 'comparison.png'))), label: 'Spectrograms (CURRENT on top, TARGET below):' }]
      : [
          { kind: 'audio', wav: new Uint8Array(readFileSync(join(dir, 'current.wav'))), label: 'current.wav (render of CURRENT patch):' },
          { kind: 'audio', wav: new Uint8Array(readFileSync(join(dir, 'target.wav'))), label: 'target.wav (render of TARGET):' },
        ];
    const { res, error } = await call(p, system, text, media);
    const parsed = res ? parseJson(res.text) : null;
    const out = join(OUT, 'kit', `${p}-${trial}.json`);
    mkdirSync(join(OUT, 'kit'), { recursive: true });
    if (parsed) writeFileSync(out, JSON.stringify(parsed.value, null, 2));
    log({ experiment: 'kit', provider: p, trial, error, ...strip(res), parsed_clean: parsed?.clean ?? null, answer_file: parsed ? out : null });
    console.log(`[kit] ${p} #${trial}:`, error ?? `${res!.latency_ms} ms, ${parsed ? (parsed.clean ? 'clean JSON' : 'JSON extracted from prose') : 'NO JSON'}`);
  }
}

function strip(res?: ModelResult) {
  if (!res) return {};
  const { raw, ...rest } = res;
  return { ...rest, raw };
}

async function piano(providers: ProviderName[]) {
  for (const p of providers) {
    const dir = join(SET_DIR, 'piano', p);
    mkdirSync(dir, { recursive: true });
    // 1. generate
    const g = await call(p, SYSTEM_PROMPT, buildGeneratePrompt(BRIEF));
    const gp = g.res ? parseJson(g.res.text) : null;
    const v1 = gp ? patchFromModel(gp.value) : null;
    log({ experiment: 'piano', step: 'generate', provider: p, error: g.error, ...strip(g.res), parsed_clean: gp?.clean ?? null, valid: v1?.ok ?? false, errors: v1 && !v1.ok ? v1.errors : undefined, patch: v1?.ok ? v1.patch : gp?.value });
    if (!v1 || !v1.ok) { console.log(`[piano] ${p} generate failed:`, g.error ?? (v1 && !v1.ok ? v1.errors : 'no JSON')); continue; }
    writeFileSync(join(dir, 'v1.json'), JSON.stringify(v1.patch, null, 2));
    console.log(`[piano] ${p} v1 "${v1.patch.name}" in ${g.res!.latency_ms} ms`);
    // 2. refine with feedback media rendered from v1
    const media: Media[] = FEEDBACK[p] === 'audio'
      ? [{ kind: 'audio', wav: feedbackWav(v1.patch) }]
      : [{ kind: 'image', png: await renderSpectrogramPng(render(v1.patch).channels, SR, { label: 'CURRENT' }) }];
    const r = await call(p, SYSTEM_PROMPT, buildRefinePrompt(v1.patch, INSTRUCTION, FEEDBACK[p]), media);
    const rp = r.res ? parseJson(r.res.text) : null;
    const v2 = rp ? patchFromModel(rp.value) : null;
    log({ experiment: 'piano', step: 'refine', provider: p, error: r.error, ...strip(r.res), parsed_clean: rp?.clean ?? null, valid: v2?.ok ?? false, errors: v2 && !v2.ok ? v2.errors : undefined, patch: v2?.ok ? v2.patch : rp?.value, changed: v2?.ok ? changedParams(v1.patch, v2.patch) : undefined });
    if (!v2 || !v2.ok) { console.log(`[piano] ${p} refine failed:`, r.error ?? (v2 && !v2.ok ? v2.errors : 'no JSON')); continue; }
    writeFileSync(join(dir, 'v2.json'), JSON.stringify(v2.patch, null, 2));
    console.log(`[piano] ${p} v2 in ${r.res!.latency_ms} ms, changed: ${changedParams(v1.patch, v2.patch).join(', ')}`);
  }
}

/** Gated RMS loudness in dBFS over 400 ms blocks (blocks quieter than -60 dBFS ignored). */
function loudnessDb(ch: Float32Array[]) {
  const block = Math.round(0.4 * SR);
  const vals: number[] = [];
  for (let s = 0; s + block <= ch[0].length; s += block / 4) {
    let sum = 0;
    for (const c of ch) for (let i = s; i < s + block; i++) sum += c[i] * c[i];
    const ms = sum / (block * ch.length);
    if (ms > 1e-6) vals.push(ms);
  }
  const mean = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
  return 10 * Math.log10(mean);
}

/** Stable Audio entry: pitch-detect each returned note and play the reference phrase through the sampler. */
function stableRenders() {
  const dir = join(SET_DIR, 'stable');
  const files = { before: join(dir, 'original.wav'), after: join(dir, 'refined.wav') };
  if (!existsSync(files.before) || !existsSync(files.after)) return null;
  const play = (f: string) => {
    const { channels, sampleRate } = decodeWav(new Uint8Array(readFileSync(f)).buffer);
    const pitch = detectPitch(channels, sampleRate);
    if (!pitch) throw new Error(`no stable pitch in ${f}`);
    // Stable Audio returned several strikes despite the "one isolated note" prompt: use only the first strike.
    const next = detectNextOnset(toMono(channels), sampleRate, pitch.onset);
    const end = next > 0 ? next : undefined;
    console.log(`[stable] ${f}: first strike ${(pitch.onset / sampleRate).toFixed(3)}–${end ? (end / sampleRate).toFixed(3) : 'end'} s`);
    console.log(`[stable] ${f}: root ${pitch.root} (${pitch.hz.toFixed(1)} Hz, ${pitch.cents >= 0 ? '+' : ''}${pitch.cents} c, confidence ${pitch.confidence.toFixed(2)})`);
    return renderSampler({ channels, sampleRate, rootMidi: pitch.midi, onset: pitch.onset, end }, REFERENCE_PHRASE, { sampleRate: SR, durationS: REFERENCE_PHRASE_DURATION_S, gain: 0.28 });
  };
  return { before: play(files.before), after: play(files.after) };
}

function blind() {
  const providers = (['gemini', 'astra', 'qwen'] as ProviderName[]).filter((p) => existsSync(join(SET_DIR, 'piano', p, 'v2.json')));
  if (!providers.length) throw new Error('no complete piano runs');
  const renders: { p: string; before: Float32Array[]; after: Float32Array[]; lufs: number }[] = providers.map((p) => {
    const v1 = JSON.parse(readFileSync(join(SET_DIR, 'piano', p, 'v1.json'), 'utf8')) as Patch;
    const v2 = JSON.parse(readFileSync(join(SET_DIR, 'piano', p, 'v2.json'), 'utf8')) as Patch;
    const before = render(v1).channels, after = render(v2).channels;
    return { p, before, after, lufs: loudnessDb(before) };
  });
  // Stable Audio (was D) was eliminated by the listener after set 1; include it only on request.
  const st = process.env.INCLUDE_STABLE ? stableRenders() : null;
  if (st) renders.push({ p: 'stable-audio', ...st, lufs: loudnessDb(st.before) });
  // One scalar per model, from its BEFORE take, applied identically to BEFORE and AFTER
  // (so "shorter ringing" isn't masked by re-normalization). Common target, lowered if any peak would exceed -1 dBFS.
  let target = -20;
  const peakAt = (r: (typeof renders)[number], t: number) => {
    const g = Math.pow(10, (t - r.lufs) / 20);
    let pk = 0;
    for (const ch of [...r.before, ...r.after]) for (const x of ch) pk = Math.max(pk, Math.abs(x * g));
    return pk;
  };
  const worst = Math.max(...renders.map((r) => peakAt(r, target)));
  if (worst > 0.89) target += 20 * Math.log10(0.89 / worst);
  // Blind labels: one random mapping for all sets (kept in blind-key.json), so a letter is the same entry in every set.
  const keyFile = join(OUT, 'blind-key.json');
  const prior = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, 'utf8')) as Record<string, { provider?: string }> : null;
  let labels: string[];
  if (prior) {
    const byProvider = Object.fromEntries(Object.entries(prior).filter(([, v]) => typeof v === 'object' && v.provider).map(([l, v]) => [v.provider!, l]));
    labels = renders.map((r) => { const l = byProvider[r.p]; if (!l) throw new Error(`no letter for ${r.p}`); return l; });
  } else {
    labels = ['A', 'B', 'C', 'D'].slice(0, renders.length);
    for (let i = labels.length - 1; i > 0; i--) { const j = randomInt(i + 1); [labels[i], labels[j]] = [labels[j], labels[i]]; }
  }
  const dir = join(SET_DIR, 'blind');
  mkdirSync(dir, { recursive: true });
  const key: Record<string, unknown> = prior ?? {};
  const setKey: Record<string, unknown> = { target_dbfs: +target.toFixed(2) };
  renders.forEach((r, i) => {
    const g = Math.pow(10, (target - r.lufs) / 20);
    const scale = (ch: Float32Array[]) => ch.map((c) => c.map((x) => x * g));
    writeFileSync(join(dir, `${labels[i]}-before.wav`), Buffer.from(encodeWav(scale(r.before), SR)));
    writeFileSync(join(dir, `${labels[i]}-after.wav`), Buffer.from(encodeWav(scale(r.after), SR)));
    key[labels[i]] = { provider: r.p };
    setKey[labels[i]] = { provider: r.p, gain_db: +(20 * Math.log10(g)).toFixed(2), peak: +peakAt(r, target).toFixed(3), before_dbfs: +r.lufs.toFixed(2) };
  });
  writeFileSync(keyFile, JSON.stringify(key, null, 2));
  writeFileSync(join(SET_DIR, 'levels.json'), JSON.stringify(setKey, null, 2));
  console.log(`wrote ${labels.length * 2} blind WAVs to ${dir} (target ${target.toFixed(1)} dBFS); set ${SET}`);
}

const [, , cmd, a, b] = process.argv;
const list = (s?: string) => (s ? s.split(',') : ['gemini', 'astra', 'qwen']) as ProviderName[];
if (cmd === 'kit') await kit(a, list(b));
else if (cmd === 'piano') await piano(list(a));
else if (cmd === 'blind') blind();
else console.log('usage: run.ts kit <dir> [models] | piano [models] | blind');
