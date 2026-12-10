// Stability AI Stable Audio client (CONTRACT §5). The ONLY file that knows Stability's API details.
// Async models (stable-audio-3): submit -> 202 {id} -> poll /v2beta/audio/results/{id}.
// Sync fallback (stable-audio-2.5): the submit call returns audio bytes directly.
// The submit POST is never retried (a retry could be charged twice); only the results GET repeats.

export const STABILITY_BASE = 'https://api.stability.ai';
export const CREDITS_PER_CALL = 8;
export const USD_PER_CREDIT = 0.01;
export const A2A_MIN_INPUT_S = 6;
export const MAX_DURATION_S = 380;

export type StabilityAudio = {
  bytes: Uint8Array;
  mime: string;
  ext: string;
  seed: number;
  model: string;
  costCredits: number;
  costUsd: number;
};

export class StabilityError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

type Opts = { apiKey: string; model?: string; timeoutMs?: number; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> };

export const defaultModel = () => Deno.env.get('STABLE_AUDIO_MODEL') || 'stable-audio-3';
const isSync = (model: string) => model.startsWith('stable-audio-2');
const endpoint = (model: string, op: 'text-to-audio' | 'audio-to-audio') =>
  `${STABILITY_BASE}/v2beta/audio/${isSync(model) ? 'stable-audio-2' : 'stable-audio'}/${op}`;

export const randomSeed = () => 1 + Math.floor(Math.random() * 4294967293);

async function errorText(res: Response) {
  const t = await res.text();
  try {
    const j = JSON.parse(t);
    return `${j.name ?? res.status}: ${(j.errors ?? []).join('; ') || t.slice(0, 200)}`;
  } catch {
    return t.slice(0, 200) || String(res.status);
  }
}

async function readAudio(res: Response, model: string, seed: number): Promise<StabilityAudio> {
  const finish = res.headers.get('finish-reason');
  if (finish && finish !== 'SUCCESS') throw new StabilityError(`generation finished with ${finish}`, 403);
  const mime = (res.headers.get('content-type') ?? 'audio/wav').split(';')[0];
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length < 44) throw new StabilityError('empty audio');
  const headerSeed = Number(res.headers.get('seed'));
  return {
    bytes,
    mime,
    ext: mime.includes('mpeg') ? 'mp3' : 'wav',
    seed: Number.isFinite(headerSeed) && headerSeed > 0 ? headerSeed : seed,
    model,
    costCredits: CREDITS_PER_CALL,
    costUsd: CREDITS_PER_CALL * USD_PER_CREDIT,
  };
}

async function run(form: FormData, op: 'text-to-audio' | 'audio-to-audio', seed: number, o: Opts): Promise<StabilityAudio> {
  const f = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const model = o.model ?? defaultModel();
  const deadline = Date.now() + (o.timeoutMs ?? 120_000);
  const headers = { authorization: `Bearer ${o.apiKey}`, accept: 'audio/*' };
  form.set('model', model);
  form.set('output_format', 'wav');
  form.set('seed', String(seed));

  const submit = await f(endpoint(model, op), { method: 'POST', headers, body: form });
  if (submit.status === 200) return readAudio(submit, model, seed);
  if (submit.status !== 202) throw new StabilityError(await errorText(submit), submit.status);
  const { id } = await submit.json();
  if (!id) throw new StabilityError('no generation id returned');

  let wait = 1000;
  while (Date.now() < deadline) {
    await sleep(wait);
    const res = await f(`${STABILITY_BASE}/v2beta/audio/results/${id}`, { headers });
    if (res.status === 200) return readAudio(res, model, seed);
    if (res.status !== 202) throw new StabilityError(await errorText(res), res.status);
    await res.body?.cancel();
    wait = Math.min(5000, Math.round(wait * 1.5));
  }
  throw new StabilityError('timed out waiting for Stable Audio result');
}

export function textToAudio(p: { prompt: string; durationS: number; seed: number }, o: Opts) {
  const form = new FormData();
  form.set('prompt', p.prompt);
  form.set('duration', String(p.durationS));
  return run(form, 'text-to-audio', p.seed, o);
}

export function audioToAudio(
  p: { prompt: string; audio: Blob; filename: string; strength: number; seed: number; durationS?: number },
  o: Opts,
) {
  const form = new FormData();
  form.set('prompt', p.prompt);
  form.set('audio', p.audio, p.filename);
  form.set('strength', String(p.strength));
  if (p.durationS) form.set('duration', String(p.durationS));
  return run(form, 'audio-to-audio', p.seed, o);
}

/** Duration of a PCM WAV from its header (null if not parseable). */
export function wavDurationS(bytes: Uint8Array): number | null {
  if (bytes.length < 44) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let byteRate = 0;
  for (let o = 12; o + 8 <= bytes.length; ) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === 'fmt ') byteRate = v.getUint32(o + 16, true);
    if (id === 'data') {
      const len = size === 0xffffffff || o + 8 + size > bytes.length ? bytes.length - o - 8 : size;
      return byteRate ? len / byteRate : null;
    }
    o += 8 + size + (size & 1);
  }
  return null;
}
