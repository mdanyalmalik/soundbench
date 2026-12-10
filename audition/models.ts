// Real model callers for the audition. No fixtures here: a failed/unavailable model is reported as such.
import { readFileSync, existsSync } from 'node:fs';

export type Media = { kind: 'audio'; wav: Uint8Array; label?: string } | { kind: 'image'; png: Uint8Array; label?: string };

export interface ModelCall {
  system: string;
  text: string;
  media?: Media[];
}

export interface ModelResult {
  provider: string;
  model: string;
  text: string;
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  cost_note: string;
  raw?: unknown;
}

export function loadEnv(path = '.env.audition') {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

/** USD per 1M tokens. Filled from provider pricing pages; null = unknown (reported as such). */
export const PRICES: Record<string, { in: number; out: number; source: string } | null> = {
  'gemini-3.8-flash': { in: 0.75, out: 3.75, source: 'intro rate until 2026-12-31 (rises to $1.50/$7.50 on 2027-01-01); third-party aggregators, unverified against Google' },
  'gpt-6.2-astra': { in: 8, out: 40, source: 'standard tier; third-party aggregators, unverified against OpenAI' },
  'Qwen/Qwen2.5-Omni-3B': { in: 0, out: 0, source: 'open weights, run locally on Apple M4 (electricity only)' },
};

function cost(model: string, inTok: number | null, outTok: number | null) {
  const p = PRICES[model];
  if (!p) return { cost_usd: null, cost_note: 'price unknown' };
  if (inTok == null || outTok == null) return { cost_usd: null, cost_note: 'usage not reported' };
  return { cost_usd: (inTok * p.in + outTok * p.out) / 1e6, cost_note: p.source };
}

async function post(url: string, headers: Record<string, string>, body: unknown) {
  const t0 = performance.now();
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const latency_ms = Math.round(performance.now() - t0);
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(json).slice(0, 500)}`);
  return { json, latency_ms };
}

export const GEMINI_MODEL = 'gemini-3.8-flash';
export async function callGemini(c: ModelCall): Promise<ModelResult> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY not set');
  const parts: unknown[] = [];
  for (const m of c.media ?? []) {
    if (m.label) parts.push({ text: m.label });
    parts.push(m.kind === 'audio' ? { inlineData: { mimeType: 'audio/wav', data: b64(m.wav) } } : { inlineData: { mimeType: 'image/png', data: b64(m.png) } });
  }
  parts.push({ text: c.text });
  const { json, latency_ms } = await post(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    { 'x-goog-api-key': key },
    { systemInstruction: { parts: [{ text: c.system }] }, contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json' } },
  );
  const text = (json.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
  const u = json.usageMetadata ?? {};
  const inTok = u.promptTokenCount ?? null;
  const outTok = u.candidatesTokenCount != null ? u.candidatesTokenCount + (u.thoughtsTokenCount ?? 0) : null;
  return { provider: 'gemini', model: json.modelVersion ?? GEMINI_MODEL, text, latency_ms, input_tokens: inTok, output_tokens: outTok, ...cost(GEMINI_MODEL, inTok, outTok), raw: { usage: u } };
}

export const ASTRA_MODEL = 'gpt-6.2-astra';
export async function callAstra(c: ModelCall): Promise<ModelResult> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY not set');
  const content: unknown[] = [];
  for (const m of c.media ?? []) {
    if (m.kind !== 'image') throw new Error('astra audition uses images only');
    if (m.label) content.push({ type: 'input_text', text: m.label });
    content.push({ type: 'input_image', image_url: `data:image/png;base64,${b64(m.png)}` });
  }
  content.push({ type: 'input_text', text: c.text });
  const { json, latency_ms } = await post(
    'https://api.openai.com/v1/responses',
    { authorization: `Bearer ${key}` },
    { model: ASTRA_MODEL, instructions: c.system, input: [{ role: 'user', content }], text: { format: { type: 'json_object' } } },
  );
  const text = json.output_text ?? (json.output ?? []).flatMap((o: any) => o.content ?? []).map((p: any) => p.text ?? '').join('');
  const inTok = json.usage?.input_tokens ?? null;
  const outTok = json.usage?.output_tokens ?? null;
  return { provider: 'astra', model: json.model ?? ASTRA_MODEL, text, latency_ms, input_tokens: inTok, output_tokens: outTok, ...cost(ASTRA_MODEL, inTok, outTok), raw: { usage: json.usage } };
}

export const QWEN_MODEL = 'Qwen/Qwen2.5-Omni-3B';
export async function callQwen(c: ModelCall): Promise<ModelResult> {
  const base = process.env.QWEN_BASE_URL ?? 'http://127.0.0.1:8765';
  const content: unknown[] = [];
  for (const m of c.media ?? []) {
    if (m.label) content.push({ type: 'text', text: m.label });
    content.push(m.kind === 'audio'
      ? { type: 'input_audio', input_audio: { data: b64(m.wav), format: 'wav' } }
      : { type: 'image_url', image_url: { url: `data:image/png;base64,${b64(m.png)}` } });
  }
  content.push({ type: 'text', text: c.text });
  const { json, latency_ms } = await post(`${base}/v1/chat/completions`, {}, {
    model: QWEN_MODEL,
    messages: [{ role: 'system', content: c.system }, { role: 'user', content }],
    max_tokens: 768,
  });
  const inTok = json.usage?.prompt_tokens ?? null;
  const outTok = json.usage?.completion_tokens ?? null;
  return { provider: 'qwen', model: QWEN_MODEL, text: json.choices?.[0]?.message?.content ?? '', latency_ms, input_tokens: inTok, output_tokens: outTok, ...cost(QWEN_MODEL, inTok, outTok), raw: { timing: json.timing } };
}

export const CALLERS = { gemini: callGemini, astra: callAstra, qwen: callQwen } as const;
export type ProviderName = keyof typeof CALLERS;

/** Extract the first JSON object from model text (tolerates code fences / prose, but records that it happened). */
export function parseJson(text: string): { value: unknown; clean: boolean } | null {
  const t = text.trim();
  try { return { value: JSON.parse(t), clean: true }; } catch { /* fall through */ }
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1);
  try { return { value: JSON.parse(body), clean: false }; } catch { return null; }
}
