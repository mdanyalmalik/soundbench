// Final audition: Astra alone vs Astra + Stable Audio vs Stable Audio alone, one flute brief.
//   node audition/final.ts astra | hybrid | stable | blind
// Real calls only. Outputs in audition/out/final (gitignored); records append to audition/out/results.jsonl.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { callAstra, parseJson, type ModelResult } from './models.ts';
import { balance, stableGenerate, CREDITS_PER_CALL } from './stability.ts';
import { patchFromModel, changedParams, type Patch } from '../src/engine/patch.ts';
import { REFERENCE_PHRASE, REFERENCE_PHRASE_DURATION_S } from '../src/engine/phrase.ts';
import { renderOfflineWithStats, encodeWav, decodeWav } from '../src/engine/offline.ts';
import { renderSpectrogramPng } from '../src/engine/spectrogram.ts';
import { detectPitch, detectNextOnset, toMono } from '../src/engine/pitch.ts';
import { renderSamplerPatch, validateSamplerParams, type SamplerParams, type SamplerSource } from '../src/engine/sampler.ts';
import { SYSTEM_PROMPT, buildGeneratePrompt, buildRefinePrompt, HYBRID_SYSTEM_PROMPT, buildHybridGeneratePrompt, buildHybridRefinePrompt } from '../src/engine/prompts.ts';

export const BRIEF = 'breathy concert flute';
export const INSTRUCTION = 'less airy hiss, drier and more intimate';
const STABLE_ALONE_PROMPT = `One isolated ${BRIEF} note, dry, no chords or accompaniment.`;
const STABLE_ALONE_REFINE = 'Less airy hiss, drier and more intimate.';
const STRENGTH = '0.5';
const SR = 48000;
const DIR = 'audition/out/final';
const opts = { sampleRate: SR, durationS: REFERENCE_PHRASE_DURATION_S };

const log = (rec: Record<string, unknown>) =>
  appendFileSync('audition/out/results.jsonl', JSON.stringify({ at: new Date().toISOString(), experiment: 'final', brief: BRIEF, instruction: INSTRUCTION, ...rec }) + '\n');
const strip = (r: ModelResult) => { const { raw, ...rest } = r; return rest; };
const save = (f: string, v: unknown) => { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, typeof v === 'string' || v instanceof Uint8Array ? v : JSON.stringify(v, null, 2)); };

/** Load a generated note as a sampler source: first strike only, pitch-detected. */
function source(file: string): SamplerSource & { info: string } {
  const { channels, sampleRate } = decodeWav(new Uint8Array(readFileSync(file)).buffer);
  const pitch = detectPitch(channels, sampleRate, { fmin: 100, fmax: 2500 });
  if (!pitch) throw new Error(`no stable pitch in ${file}`);
  const next = detectNextOnset(toMono(channels), sampleRate, pitch.onset, 0.3);
  const end = next > 0 ? next : undefined;
  const info = `root ${pitch.root} (${pitch.hz.toFixed(1)} Hz, ${pitch.cents >= 0 ? '+' : ''}${pitch.cents} c, conf ${pitch.confidence.toFixed(2)}), note ${(pitch.onset / sampleRate).toFixed(2)}–${end ? (end / sampleRate).toFixed(2) : (channels[0].length / sampleRate).toFixed(2)} s`;
  return { channels, sampleRate, rootMidi: pitch.midi, onset: pitch.onset, end, info };
}

const NEUTRAL: SamplerParams = { attack_s: 0.003, hold_decay_s: 30, release_s: 0.3, tone_hz: 18000, reverb_mix: 0, reverb_size_s: 1.5, gain_db: 0 };

async function astra() {
  const g = await callAstra({ system: SYSTEM_PROMPT, text: buildGeneratePrompt(BRIEF) });
  const v1 = patchFromModel(parseJson(g.text)?.value);
  log({ entry: 'astra', step: 'generate', ...strip(g), valid: v1.ok, errors: v1.ok ? undefined : v1.errors, patch: v1.ok ? v1.patch : g.text });
  if (!v1.ok) throw new Error('astra generate invalid: ' + v1.errors.join('; '));
  save(join(DIR, 'astra/v1.json'), v1.patch);
  console.log(`[astra] v1 "${v1.patch.name}" ${g.latency_ms} ms $${g.cost_usd?.toFixed(4)}`);
  const png = await renderSpectrogramPng(renderOfflineWithStats(v1.patch, REFERENCE_PHRASE, { ...opts, safetyClip: false }).channels, SR, { label: 'CURRENT' });
  const r = await callAstra({ system: SYSTEM_PROMPT, text: buildRefinePrompt(v1.patch, INSTRUCTION, 'spectrogram'), media: [{ kind: 'image', png }] });
  const v2 = patchFromModel(parseJson(r.text)?.value);
  log({ entry: 'astra', step: 'refine', ...strip(r), valid: v2.ok, errors: v2.ok ? undefined : v2.errors, patch: v2.ok ? v2.patch : r.text, changed: v2.ok ? changedParams(v1.patch, v2.patch) : undefined });
  if (!v2.ok) throw new Error('astra refine invalid: ' + v2.errors.join('; '));
  save(join(DIR, 'astra/v2.json'), v2.patch);
  console.log(`[astra] v2 ${r.latency_ms} ms $${r.cost_usd?.toFixed(4)}, changed: ${changedParams(v1.patch, v2.patch).join(', ')}`);
}

async function hybrid() {
  const d = join(DIR, 'hybrid');
  let v1: { name: string; description: string; stable_prompt: string; sampler: SamplerParams };
  if (existsSync(join(d, 'v1.json'))) v1 = JSON.parse(readFileSync(join(d, 'v1.json'), 'utf8'));
  else {
    const g = await callAstra({ system: HYBRID_SYSTEM_PROMPT, text: buildHybridGeneratePrompt(BRIEF) });
    const j = parseJson(g.text)?.value as Record<string, unknown> | undefined;
    const sp = validateSamplerParams(j?.sampler);
    const ok = !!j && typeof j.stable_prompt === 'string' && sp.ok;
    log({ entry: 'hybrid', step: 'astra-generate', ...strip(g), valid: ok, errors: sp.ok ? undefined : sp.errors, answer: j ?? g.text });
    if (!ok || !sp.ok) throw new Error('hybrid generate invalid');
    v1 = { name: String(j!.name), description: String(j!.description), stable_prompt: String(j!.stable_prompt), sampler: sp.params };
    save(join(d, 'v1.json'), v1);
    console.log(`[hybrid] Astra prompt in ${g.latency_ms} ms $${g.cost_usd?.toFixed(4)}: ${v1.stable_prompt}`);
  }
  if (!existsSync(join(d, 'note.wav'))) {
    const credits = await balance();
    if (credits < CREDITS_PER_CALL) throw new Error(`need ${CREDITS_PER_CALL} Stability credits, have ${credits}`);
    const s = await stableGenerate('text-to-audio', { prompt: v1.stable_prompt });
    save(join(d, 'note.wav'), s.audio);
    log({ entry: 'hybrid', step: 'stable-generate', provider: 'stable-audio', model: 'stable-audio-3', latency_ms: s.latency_ms, cost_usd: s.cost_usd, generation_id: s.id, seed: s.seed, prompt: v1.stable_prompt });
    console.log(`[hybrid] Stable Audio note in ${s.latency_ms} ms $${s.cost_usd}`);
  }
  const src = source(join(d, 'note.wav'));
  console.log(`[hybrid] ${src.info}`);
  const png = await renderSpectrogramPng(renderSamplerPatch(src, v1.sampler, REFERENCE_PHRASE, opts), SR, { label: 'CURRENT' });
  const r = await callAstra({ system: HYBRID_SYSTEM_PROMPT, text: buildHybridRefinePrompt(v1, INSTRUCTION), media: [{ kind: 'image', png }] });
  const j = parseJson(r.text)?.value as Record<string, unknown> | undefined;
  const sp = validateSamplerParams(j?.sampler);
  const changed = sp.ok ? (Object.keys(sp.params) as (keyof SamplerParams)[]).filter((k) => sp.params[k] !== v1.sampler[k]) : undefined;
  log({ entry: 'hybrid', step: 'astra-refine', ...strip(r), valid: sp.ok, errors: sp.ok ? undefined : sp.errors, answer: j ?? r.text, changed });
  if (!sp.ok) throw new Error('hybrid refine invalid: ' + sp.errors.join('; '));
  save(join(d, 'v2.json'), { ...v1, name: j!.name ?? v1.name, description: j!.description ?? v1.description, sampler: sp.params });
  console.log(`[hybrid] refine ${r.latency_ms} ms $${r.cost_usd?.toFixed(4)}, changed: ${changed!.join(', ')}`);
}

async function stable() {
  const d = join(DIR, 'stable');
  const need = (existsSync(join(d, 'original.wav')) ? 0 : 1) + (existsSync(join(d, 'refined.wav')) ? 0 : 1);
  const credits = await balance();
  console.log(`[stable] balance ${credits} credits, need ${need * CREDITS_PER_CALL}`);
  if (credits < need * CREDITS_PER_CALL) throw new Error('not enough Stability credits; nothing was spent');
  if (!existsSync(join(d, 'original.wav'))) {
    const s = await stableGenerate('text-to-audio', { prompt: STABLE_ALONE_PROMPT });
    save(join(d, 'original.wav'), s.audio);
    log({ entry: 'stable', step: 'generate', provider: 'stable-audio', model: 'stable-audio-3', latency_ms: s.latency_ms, cost_usd: s.cost_usd, generation_id: s.id, prompt: STABLE_ALONE_PROMPT });
    console.log(`[stable] original ${s.latency_ms} ms`);
  }
  if (!existsSync(join(d, 'refined.wav'))) {
    const s = await stableGenerate('audio-to-audio', { prompt: STABLE_ALONE_REFINE, strength: STRENGTH }, new Uint8Array(readFileSync(join(d, 'original.wav'))));
    save(join(d, 'refined.wav'), s.audio);
    log({ entry: 'stable', step: 'refine', provider: 'stable-audio', model: 'stable-audio-3', latency_ms: s.latency_ms, cost_usd: s.cost_usd, generation_id: s.id, prompt: STABLE_ALONE_REFINE, strength: STRENGTH });
    console.log(`[stable] refined ${s.latency_ms} ms`);
  }
}

function loudnessDb(ch: Float32Array[]) {
  const block = Math.round(0.4 * SR), vals: number[] = [];
  for (let s = 0; s + block <= ch[0].length; s += block / 4) {
    let sum = 0;
    for (const c of ch) for (let i = s; i < s + block; i++) sum += c[i] * c[i];
    const ms = sum / (block * ch.length);
    if (ms > 1e-6) vals.push(ms);
  }
  return 10 * Math.log10(vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length));
}

function blind() {
  const entries: { p: string; before: Float32Array[]; after: Float32Array[] }[] = [];
  if (existsSync(join(DIR, 'astra/v2.json'))) {
    const r = (f: string) => renderOfflineWithStats(JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Patch, REFERENCE_PHRASE, { ...opts, safetyClip: false }).channels;
    entries.push({ p: 'astra', before: r('astra/v1.json'), after: r('astra/v2.json') });
  }
  if (existsSync(join(DIR, 'hybrid/v2.json'))) {
    const src = source(join(DIR, 'hybrid/note.wav'));
    const p = (f: string) => (JSON.parse(readFileSync(join(DIR, f), 'utf8')) as { sampler: SamplerParams }).sampler;
    entries.push({ p: 'astra+stable', before: renderSamplerPatch(src, p('hybrid/v1.json'), REFERENCE_PHRASE, opts), after: renderSamplerPatch(src, p('hybrid/v2.json'), REFERENCE_PHRASE, opts) });
  }
  if (existsSync(join(DIR, 'stable/refined.wav'))) {
    const a = source(join(DIR, 'stable/original.wav')), b = source(join(DIR, 'stable/refined.wav'));
    console.log(`[stable] original ${a.info}\n[stable] refined ${b.info}`);
    entries.push({ p: 'stable', before: renderSamplerPatch(a, NEUTRAL, REFERENCE_PHRASE, opts), after: renderSamplerPatch(b, NEUTRAL, REFERENCE_PHRASE, opts) });
  }
  const rs = entries.map((e) => ({ ...e, lufs: loudnessDb(e.before) }));
  let target = -20;
  const peak = (r: (typeof rs)[number], t: number) => {
    const g = Math.pow(10, (t - r.lufs) / 20);
    let pk = 0;
    for (const ch of [...r.before, ...r.after]) for (const x of ch) pk = Math.max(pk, Math.abs(x * g));
    return pk;
  };
  const worst = Math.max(...rs.map((r) => peak(r, target)));
  if (worst > 0.89) target += 20 * Math.log10(0.89 / worst);
  const keyFile = join(DIR, 'blind-key.json');
  const prior = existsSync(keyFile) ? (JSON.parse(readFileSync(keyFile, 'utf8')) as Record<string, string>) : {};
  const used = new Set(Object.values(prior));
  const free = ['A', 'B', 'C'].filter((l) => !used.has(l));
  for (let i = free.length - 1; i > 0; i--) { const j = randomInt(i + 1); [free[i], free[j]] = [free[j], free[i]]; }
  const key: Record<string, string> = { ...prior };
  for (const r of rs) if (!Object.keys(key).includes(r.p)) key[r.p] = free.shift()!;
  mkdirSync(join(DIR, 'blind'), { recursive: true });
  for (const r of rs) {
    const g = Math.pow(10, (target - r.lufs) / 20);
    const sc = (ch: Float32Array[]) => ch.map((c) => c.map((x) => x * g));
    writeFileSync(join(DIR, 'blind', `${key[r.p]}-before.wav`), Buffer.from(encodeWav(sc(r.before), SR)));
    writeFileSync(join(DIR, 'blind', `${key[r.p]}-after.wav`), Buffer.from(encodeWav(sc(r.after), SR)));
  }
  writeFileSync(keyFile, JSON.stringify(key, null, 2));
  console.log(`wrote ${rs.length * 2} blind WAVs (target ${target.toFixed(1)} dBFS, worst peak ${Math.min(0.89, worst).toFixed(2)})`);
}

const cmd = process.argv[2];
if (cmd === 'astra') await astra();
else if (cmd === 'hybrid') await hybrid();
else if (cmd === 'stable') await stable();
else if (cmd === 'blind') blind();
else console.log('usage: final.ts astra | hybrid | stable | blind');
