// Patch providers for the `patch` Edge Function. Prompts and schema come from the engine
// (src/engine/prompts.ts, patch.ts) so the app uses exactly what was auditioned.
import { PARAM_KEYS, clampPatch, patchFromModel, patchJsonSchema, validatePatch, type Patch } from '../../../src/engine/patch.ts';
import { REFERENCE_PHRASE, REFERENCE_PHRASE_DURATION_S } from '../../../src/engine/phrase.ts';
import { encodeWav, renderOffline } from '../../../src/engine/offline.ts';
import { renderSpectrogramPng } from '../../../src/engine/spectrogram.ts';
import { SYSTEM_PROMPT, buildGeneratePrompt, buildRefinePrompt } from '../../../src/engine/prompts.ts';
import { FIXTURE_MODEL, fixtureGenerate, fixtureRefine } from '../../../src/shared/fixturePatch.ts';

export type ProviderName = 'gemini' | 'astra' | 'qwen' | 'fixture' | 'hybrid';

export type ProviderInput =
  | { kind: 'generate'; brief: string; variant: number }
  | { kind: 'refine'; base: Patch; instruction: string };

export type ProviderOutput = {
  draft: unknown; // model JSON: {name, description, params}
  provider: ProviderName;
  model: string;
  tokensIn?: number;
  tokensOut?: number;
};

export type ProviderErrorCode = 'provider_error' | 'provider_out_of_credits' | 'provider_rate_limited';

export class ProviderError extends Error {
  constructor(message: string, readonly code: ProviderErrorCode = 'provider_error') {
    super(message);
  }
}

/** Astra (gpt-6.2-astra) token prices, USD per 1M tokens. */
export const ASTRA_USD_PER_M = { in: 8, out: 40 };
export const astraUsd = (tokensIn = 0, tokensOut = 0) => (tokensIn * ASTRA_USD_PER_M.in + tokensOut * ASTRA_USD_PER_M.out) / 1e6;

/** Maps a provider HTTP failure to a typed error (quota/billing exhaustion vs rate limit). */
export function httpError(status: number, text: string): ProviderError {
  if (status === 429 && /insufficient_quota|billing_hard_limit/i.test(text))
    return new ProviderError('Model API spend limit reached', 'provider_out_of_credits');
  if (status === 402) return new ProviderError('Model API spend limit reached', 'provider_out_of_credits');
  if (status === 429) return new ProviderError('Model API is rate limited, try again shortly', 'provider_rate_limited');
  return new ProviderError(`HTTP ${status}: ${text.slice(0, 300)}`);
}

const env = (k: string) => Deno.env.get(k) ?? '';
const FEEDBACK_SR = 24000;

export function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** CONTRACT §4: server-side render of the CURRENT patch on the reference phrase. */
function renderReference(patch: Patch) {
  return renderOffline(patch, REFERENCE_PHRASE, { sampleRate: FEEDBACK_SR, durationS: REFERENCE_PHRASE_DURATION_S });
}

function parseJsonText(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(t);
  } catch {
    const m = t.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new ProviderError('model did not return JSON');
  }
}

/** Gemini's schema dialect: drop keys it may reject; strict validation happens afterwards. */
function stripForGemini(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(stripForGemini);
  if (s && typeof s === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s)) if (k !== 'additionalProperties') out[k] = stripForGemini(v);
    return out;
  }
  return s;
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal, fetchImpl: typeof fetch = fetch) {
  const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  const text = await res.text();
  if (!res.ok) throw httpError(res.status, text);
  return JSON.parse(text);
}

async function gemini(input: ProviderInput, signal: AbortSignal): Promise<ProviderOutput> {
  const key = env('GEMINI_API_KEY');
  if (!key) throw new ProviderError('GEMINI_API_KEY not set');
  const model = env('GEMINI_MODEL') || 'gemini-3.8-flash';
  const parts: unknown[] = [];
  if (input.kind === 'refine') {
    parts.push({ text: buildRefinePrompt(input.base, input.instruction, 'audio') });
    const wav = new Uint8Array(encodeWav(renderReference(input.base), FEEDBACK_SR));
    parts.push({ inlineData: { mimeType: 'audio/wav', data: b64(wav) } });
  } else parts.push({ text: buildGeneratePrompt(input.brief) });
  const json = await postJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { 'x-goog-api-key': key },
    {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: stripForGemini(patchJsonSchema()),
        temperature: input.kind === 'generate' && input.variant > 0 ? 1.0 : 0.7,
      },
    },
    signal,
  );
  const text = (json.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? '').join('');
  if (!text) throw new ProviderError(`empty Gemini response (${json.candidates?.[0]?.finishReason ?? 'no candidates'})`);
  return {
    draft: parseJsonText(text),
    provider: 'gemini',
    model,
    tokensIn: json.usageMetadata?.promptTokenCount,
    tokensOut: json.usageMetadata?.candidatesTokenCount,
  };
}

async function astra(input: ProviderInput, signal: AbortSignal): Promise<ProviderOutput> {
  const key = env('OPENAI_API_KEY');
  if (!key) throw new ProviderError('OPENAI_API_KEY not set');
  const model = env('ASTRA_MODEL') || 'gpt-6.2-astra';
  const content: unknown[] = [];
  if (input.kind === 'refine') {
    content.push({ type: 'input_text', text: buildRefinePrompt(input.base, input.instruction, 'spectrogram') });
    const png = await renderSpectrogramPng(renderReference(input.base), FEEDBACK_SR, { label: `CURRENT: ${input.base.name}` });
    content.push({ type: 'input_image', image_url: `data:image/png;base64,${b64(png)}` });
  } else content.push({ type: 'input_text', text: buildGeneratePrompt(input.brief) });
  const json = await postJson(
    'https://api.openai.com/v1/responses',
    { authorization: `Bearer ${key}` },
    {
      model,
      instructions: SYSTEM_PROMPT,
      input: [{ role: 'user', content }],
      text: { format: { type: 'json_schema', name: 'soundbench_patch', schema: patchJsonSchema(), strict: true } },
    },
    signal,
  );
  const text = (json.output ?? [])
    .filter((o: { type: string }) => o.type === 'message')
    .flatMap((o: { content: { type: string; text?: string }[] }) => o.content)
    .filter((c: { type: string }) => c.type === 'output_text')
    .map((c: { text?: string }) => c.text ?? '')
    .join('');
  if (!text) throw new ProviderError(`empty Astra response (${json.status ?? 'unknown status'})`);
  return { draft: parseJsonText(text), provider: 'astra', model, tokensIn: json.usage?.input_tokens, tokensOut: json.usage?.output_tokens };
}

function responsesText(json: { output?: unknown[]; status?: string }): string {
  return ((json.output ?? []) as { type: string; content?: { type: string; text?: string }[] }[])
    .filter((o) => o.type === 'message')
    .flatMap((o) => o.content ?? [])
    .filter((c) => c.type === 'output_text')
    .map((c) => c.text ?? '')
    .join('');
}

/** Astra via the OpenAI Responses API in json_object mode (hybrid provider). */
export async function callOpenAiJson(instructions: string, content: unknown[], temperature?: number, fetchImpl: typeof fetch = fetch) {
  const key = env('OPENAI_API_KEY');
  if (!key) throw new ProviderError('OPENAI_API_KEY not set');
  const model = env('ASTRA_MODEL') || 'gpt-6.2-astra';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(env('PROVIDER_TIMEOUT_MS')) || 30000);
  try {
    const json = await postJson(
      'https://api.openai.com/v1/responses',
      { authorization: `Bearer ${key}` },
      { model, instructions, input: [{ role: 'user', content }], text: { format: { type: 'json_object' } }, ...(temperature != null ? { temperature } : {}) },
      ctrl.signal,
      fetchImpl,
    );
    const text = responsesText(json);
    if (!text) throw new ProviderError(`empty Astra response (${json.status ?? 'unknown status'})`);
    const parsed = parseJsonText(text);
    if (!parsed || typeof parsed !== 'object') throw new ProviderError('Astra did not return a JSON object');
    return { json: parsed, model, costUsd: astraUsd(json.usage?.input_tokens, json.usage?.output_tokens) };
  } catch (e) {
    if (ctrl.signal.aborted) throw new ProviderError('Astra timed out');
    throw e instanceof ProviderError ? e : new ProviderError(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}

async function qwen(input: ProviderInput, signal: AbortSignal): Promise<ProviderOutput> {
  const base = env('QWEN_BASE_URL').replace(/\/$/, '');
  if (!base) throw new ProviderError('QWEN_BASE_URL not set');
  const model = env('QWEN_MODEL') || 'Qwen/Qwen2.5-Omni-3B';
  const content: unknown[] = [];
  if (input.kind === 'refine') {
    content.push({ type: 'text', text: buildRefinePrompt(input.base, input.instruction, 'audio') });
    const wav = new Uint8Array(encodeWav(renderReference(input.base), FEEDBACK_SR));
    content.push({ type: 'input_audio', input_audio: { data: b64(wav), format: 'wav' } });
  } else content.push({ type: 'text', text: buildGeneratePrompt(input.brief) });
  const key = env('QWEN_API_KEY');
  const json = await postJson(
    `${base}/chat/completions`,
    key ? { authorization: `Bearer ${key}` } : {},
    {
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content },
      ],
      modalities: ['text'], // text output only: talker disabled
      temperature: 0.6,
      max_tokens: 800,
    },
    signal,
  );
  const text = json.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text) throw new ProviderError('empty Qwen response');
  return { draft: parseJsonText(text), provider: 'qwen', model, tokensIn: json.usage?.prompt_tokens, tokensOut: json.usage?.completion_tokens };
}

function fixture(input: ProviderInput): ProviderOutput {
  const draft = input.kind === 'generate' ? fixtureGenerate(input.brief, input.variant) : fixtureRefine(input.base, input.instruction);
  return { draft, provider: 'fixture', model: FIXTURE_MODEL, tokensIn: 0, tokensOut: 0 };
}

export function selectedProvider(): ProviderName {
  const p = (env('PATCH_PROVIDER') || 'fixture').toLowerCase();
  return (['gemini', 'astra', 'qwen', 'fixture', 'hybrid'] as const).includes(p as ProviderName) ? (p as ProviderName) : 'fixture';
}

export async function callProvider(name: ProviderName, input: ProviderInput): Promise<ProviderOutput> {
  if (name === 'fixture') return fixture(input);
  if (name === 'hybrid') throw new ProviderError('hybrid is handled by hybrid.ts');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(env('PROVIDER_TIMEOUT_MS')) || 45000);
  try {
    if (name === 'gemini') return await gemini(input, ctrl.signal);
    if (name === 'astra') return await astra(input, ctrl.signal);
    return await qwen(input, ctrl.signal);
  } catch (e) {
    if (ctrl.signal.aborted) throw new ProviderError('provider timed out');
    throw e instanceof ProviderError ? e : new ProviderError(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}

export function estimateCost(out: ProviderOutput): number | null {
  if (out.provider === 'fixture') return 0;
  const rin = Number(env('COST_IN_PER_M'));
  const rout = Number(env('COST_OUT_PER_M'));
  if (!rin && !rout) return out.provider === 'astra' ? astraUsd(out.tokensIn, out.tokensOut) : null;
  return ((out.tokensIn ?? 0) * (rin || 0) + (out.tokensOut ?? 0) * (rout || 0)) / 1e6;
}

/** Strict schema check first; if the model only strayed out of range, clamp onto the base. */
export function acceptModelPatch(draft: unknown, base: Patch | undefined): Patch {
  const strict = patchFromModel(draft);
  if (strict.ok) return strict.patch;
  const d = draft as { params?: Record<string, unknown> } | null;
  const complete = !!d?.params && PARAM_KEYS.every((k) => typeof d.params![k] === 'number' && Number.isFinite(d.params![k]));
  if (!complete) throw new ProviderError(`invalid patch from model: ${strict.errors.slice(0, 3).join('; ')}`);
  const repaired = clampPatch(draft, base);
  const v = validatePatch(repaired);
  if (!v.ok) throw new ProviderError(`invalid patch after clamp: ${v.errors.join('; ')}`);
  return v.patch;
}
