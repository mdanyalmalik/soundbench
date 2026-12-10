// Direct Stable Audio calls for the LOCAL blind test (the app uses the stable-audio Edge Function).
// Free-tier safe: checks balance first; each paid POST is sent exactly once (no retries); only free GET polling repeats.
//   node audition/stable.ts
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnv } from './models.ts';

loadEnv();
const KEY = process.env.STABILITY_API_KEY;
if (!KEY) throw new Error('STABILITY_API_KEY not set');
const API = 'https://api.stability.ai';
const MODEL = 'stable-audio-3';
const PROMPT = 'One isolated glassy electric-piano note, warm body, dry, no chords or accompaniment.';
const REFINE = 'Keep the glassy strike, shorten the ringing.';
const STRENGTH = 0.5;
const CREDITS_PER_CALL = 8; // docs.stability.ai/pricing, 1 credit = $0.01
const OUT = `audition/out/sets/${process.env.SET ?? '1'}/stable`;
mkdirSync(OUT, { recursive: true });
const auth = { authorization: `Bearer ${KEY}` };

async function balance(): Promise<number> {
  const r = await fetch(`${API}/v1/user/balance`, { headers: auth });
  if (!r.ok) throw new Error(`balance HTTP ${r.status}: ${await r.text()}`);
  return ((await r.json()) as { credits: number }).credits;
}

async function generate(path: string, form: FormData): Promise<{ audio: Uint8Array; latency_ms: number; id: string; seed: string | null }> {
  const t0 = performance.now();
  const r = await fetch(`${API}${path}`, { method: 'POST', headers: { ...auth, accept: 'application/json' }, body: form });
  const body = await r.json().catch(() => ({}));
  if (r.status !== 202 && r.status !== 200) throw new Error(`POST ${path} HTTP ${r.status}: ${JSON.stringify(body)}`);
  const id = (body as { id?: string }).id;
  if (!id) throw new Error(`no generation id: ${JSON.stringify(body).slice(0, 300)}`);
  for (let i = 0; i < 120; i++) {
    await new Promise((res) => setTimeout(res, i < 10 ? 1000 : 2000));
    const g = await fetch(`${API}/v2beta/audio/results/${id}`, { headers: { ...auth, accept: 'audio/*' } });
    if (g.status === 202) continue;
    if (!g.ok) throw new Error(`poll HTTP ${g.status}: ${await g.text()}`);
    return { audio: new Uint8Array(await g.arrayBuffer()), latency_ms: Math.round(performance.now() - t0), id, seed: g.headers.get('seed') };
  }
  throw new Error(`timed out polling ${id}`);
}

const log = (rec: Record<string, unknown>) => appendFileSync('audition/out/results.jsonl', JSON.stringify({ at: new Date().toISOString(), experiment: 'piano', provider: 'stable-audio', model: MODEL, ...rec }) + '\n');

const start = await balance();
console.log(`balance: ${start} credits`);
const need = (existsSync(join(OUT, 'original.wav')) ? 0 : 1) + (existsSync(join(OUT, 'refined.wav')) ? 0 : 1);
if (start < need * CREDITS_PER_CALL) throw new Error(`need ${need * CREDITS_PER_CALL} credits, have ${start}`);

if (!existsSync(join(OUT, 'original.wav'))) {
  const f = new FormData();
  f.set('prompt', PROMPT); f.set('model', MODEL); f.set('duration', '8'); f.set('output_format', 'wav');
  const r = await generate('/v2beta/audio/stable-audio/text-to-audio', f);
  writeFileSync(join(OUT, 'original.wav'), r.audio);
  log({ step: 'generate', latency_ms: r.latency_ms, generation_id: r.id, seed: r.seed, prompt: PROMPT, cost_usd: CREDITS_PER_CALL / 100, cost_note: `${CREDITS_PER_CALL} credits @ $0.01 (docs.stability.ai/pricing)` });
  console.log(`original: ${r.audio.length} bytes in ${r.latency_ms} ms`);
}
if (!existsSync(join(OUT, 'refined.wav'))) {
  const f = new FormData();
  f.set('prompt', REFINE); f.set('model', MODEL); f.set('duration', '8'); f.set('output_format', 'wav'); f.set('strength', String(STRENGTH));
  f.set('audio', new Blob([readFileSync(join(OUT, 'original.wav'))], { type: 'audio/wav' }), 'original.wav');
  const r = await generate('/v2beta/audio/stable-audio/audio-to-audio', f);
  writeFileSync(join(OUT, 'refined.wav'), r.audio);
  log({ step: 'refine', latency_ms: r.latency_ms, generation_id: r.id, seed: r.seed, prompt: REFINE, strength: STRENGTH, cost_usd: CREDITS_PER_CALL / 100, cost_note: `${CREDITS_PER_CALL} credits @ $0.01 (docs.stability.ai/pricing)` });
  console.log(`refined: ${r.audio.length} bytes in ${r.latency_ms} ms`);
}
const end = await balance();
console.log(`balance after: ${end} credits (used ${+(start - end).toFixed(2)})`);
