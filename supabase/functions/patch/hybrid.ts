// Production provider (CONTRACT §6): Astra writes a Stable Audio prompt + sampler params, Stable Audio 3
// renders one note, the server pitch-detects it -> patch v2. Refine adjusts sampler params only (same source).
import { SAMPLER_ENGINE_ID, validateAnyPatch, type SamplerPatch } from '../../../src/engine/patch.ts';
import { SAMPLER_KEYS, SAMPLER_SPECS, renderSamplerPatch, sourceFromPatch, type SamplerParams } from '../../../src/engine/sampler.ts';
import { decodeWav } from '../../../src/engine/offline.ts';
import { detectNextOnset, detectPitch, toMono } from '../../../src/engine/pitch.ts';
import { REFERENCE_PHRASE, REFERENCE_PHRASE_DURATION_S } from '../../../src/engine/phrase.ts';
import { renderSpectrogramPng } from '../../../src/engine/spectrogram.ts';
import { HYBRID_SYSTEM_PROMPT, buildHybridGeneratePrompt, buildHybridRefinePrompt } from '../../../src/engine/prompts.ts';
import { StabilityError, randomSeed, textToAudio } from '../_shared/stabilityClient.ts';
import { ProviderError, astraUsd, callOpenAiJson, b64 } from './providers.ts';

export const HYBRID_PROVIDER = 'astra+stable-audio';
export const STABLE_MODEL = 'stable-audio-3';
const FEEDBACK_SR = 24000;

export type HybridDeps = {
  /** stores the WAV at `{uid}/{id}.wav` in bucket `samples` and inserts the samples row */
  storeSample: (s: { id: string; objectPath: string; bytes: Uint8Array; mime: string; prompt: string; seed: number; costUsd: number; latencyMs: number }) => Promise<void>;
  /** downloads `{uid}/{id}.wav` from bucket `samples` */
  loadSample: (objectPath: string) => Promise<ArrayBuffer>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

export type HybridOutput = { patch: SamplerPatch; provider: string; model: string; costUsd: number };

const env = (k: string) => Deno.env.get(k) ?? '';
const str = (x: unknown, max: number) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, max) : null);

/** Clamp model sampler params onto SAMPLER_SPECS (missing -> base or default). */
export function clampSampler(x: unknown, base?: SamplerParams): SamplerParams {
  const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  const out = {} as SamplerParams;
  for (const k of SAMPLER_KEYS) {
    const s = SAMPLER_SPECS[k];
    const v = o[k];
    out[k] = typeof v === 'number' && Number.isFinite(v) ? Math.min(s.max, Math.max(s.min, v)) : (base?.[k] ?? s.default);
  }
  return out;
}

/** `samples/{uid}/{id}.wav` (patch) -> `{uid}/{id}.wav` (object key in bucket `samples`). */
export const objectKey = (samplePath: string) => samplePath.replace(/^samples\//, '');

function finish(p: SamplerPatch): SamplerPatch {
  const v = validateAnyPatch(p);
  if (!v.ok) throw new ProviderError(`invalid sampler patch: ${v.errors.slice(0, 3).join('; ')}`);
  return v.patch as SamplerPatch;
}

export async function hybridGenerate(uid: string, brief: string, variant: number, deps: HybridDeps): Promise<HybridOutput> {
  const a = await callOpenAiJson(HYBRID_SYSTEM_PROMPT, [{ type: 'input_text', text: buildHybridGeneratePrompt(brief) }], variant > 0 ? 1.0 : undefined, deps.fetchImpl);
  const d = a.json as Record<string, unknown>;
  const stablePrompt = str(d.stable_prompt, 2000);
  if (!stablePrompt) throw new ProviderError('model returned no stable_prompt');
  const params = clampSampler(d.sampler);

  // Exactly one paid Stability POST (never retried); only the results GET polls.
  const key = env('STABILITY_API_KEY');
  if (!key) throw new ProviderError('STABILITY_API_KEY not set');
  const t0 = performance.now();
  let audio;
  try {
    audio = await textToAudio(
      { prompt: stablePrompt, durationS: 8, seed: randomSeed() },
      { apiKey: key, model: STABLE_MODEL, timeoutMs: Number(env('STABILITY_TIMEOUT_MS')) || 100_000, fetchImpl: deps.fetchImpl, sleep: deps.sleep },
    );
  } catch (e) {
    if (e instanceof StabilityError && e.status === 402) throw new ProviderError('Sound generation credits are used up', 'provider_out_of_credits');
    if (e instanceof StabilityError && e.status === 429) throw new ProviderError('Sound generation is rate limited, try again shortly', 'provider_rate_limited');
    throw new ProviderError(`Stable Audio: ${e instanceof Error ? e.message : String(e)}`);
  }
  const stableMs = Math.round(performance.now() - t0);

  const { channels, sampleRate } = decodeWav(audio.bytes.buffer.slice(audio.bytes.byteOffset, audio.bytes.byteOffset + audio.bytes.byteLength) as ArrayBuffer);
  const pitch = detectPitch(channels, sampleRate, { fmin: 50, fmax: 2500 });
  if (!pitch) throw new ProviderError('no stable pitch in the generated note');
  const next = detectNextOnset(toMono(channels), sampleRate, pitch.onset, 0.3);

  const id = crypto.randomUUID();
  const objectPath = `${uid}/${id}.wav`;
  await deps.storeSample({ id, objectPath, bytes: audio.bytes, mime: 'audio/wav', prompt: stablePrompt, seed: audio.seed, costUsd: audio.costUsd, latencyMs: stableMs });

  const patch = finish({
    schema_version: 2,
    engine: SAMPLER_ENGINE_ID,
    name: str(d.name, 80) ?? 'Untitled',
    description: str(d.description, 300) ?? '',
    source: {
      sample_path: `samples/${objectPath}`,
      stable_prompt: stablePrompt,
      model: STABLE_MODEL,
      seed: String(audio.seed),
      root_midi: pitch.midi,
      onset_s: pitch.onset / sampleRate,
      end_s: next > 0 ? next / sampleRate : null,
    },
    params,
  });
  return { patch, provider: HYBRID_PROVIDER, model: `${a.model}+${STABLE_MODEL}`, costUsd: a.costUsd + audio.costUsd };
}

export async function hybridRefine(base: SamplerPatch, instruction: string, deps: HybridDeps): Promise<HybridOutput> {
  const wav = await deps.loadSample(objectKey(base.source.sample_path));
  const { channels, sampleRate } = decodeWav(wav);
  const src = sourceFromPatch(base.source, channels, sampleRate);
  const audio = renderSamplerPatch(src, base.params, REFERENCE_PHRASE, { sampleRate: FEEDBACK_SR, durationS: REFERENCE_PHRASE_DURATION_S });
  const png = await renderSpectrogramPng(audio, FEEDBACK_SR, { label: `CURRENT: ${base.name}` });
  const current = { name: base.name, description: base.description, stable_prompt: base.source.stable_prompt, sampler: base.params };
  const a = await callOpenAiJson(
    HYBRID_SYSTEM_PROMPT,
    [
      { type: 'input_text', text: buildHybridRefinePrompt(current, instruction) },
      { type: 'input_image', image_url: `data:image/png;base64,${b64(png)}` },
    ],
    undefined,
    deps.fetchImpl,
  );
  const d = a.json as Record<string, unknown>;
  const patch = finish({
    ...base,
    name: str(d.name, 80) ?? base.name,
    description: str(d.description, 300) ?? base.description,
    params: clampSampler(d.sampler, base.params),
  });
  return { patch, provider: HYBRID_PROVIDER, model: a.model, costUsd: a.costUsd };
}

export { astraUsd };
