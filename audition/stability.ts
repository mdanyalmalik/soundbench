// Direct Stability (Stable Audio 3) calls for the LOCAL audition. Each paid POST is sent exactly once; only free GET polling repeats.
import { loadEnv } from './models.ts';
loadEnv();
const API = 'https://api.stability.ai';
export const STABLE_MODEL = 'stable-audio-3';
export const CREDITS_PER_CALL = 8; // docs.stability.ai/pricing; 1 credit = $0.01
const auth = () => {
  const k = process.env.STABILITY_API_KEY;
  if (!k) throw new Error('STABILITY_API_KEY not set');
  return { authorization: `Bearer ${k}` };
};

export async function balance(): Promise<number> {
  const r = await fetch(`${API}/v1/user/balance`, { headers: auth() });
  if (!r.ok) throw new Error(`balance HTTP ${r.status}: ${await r.text()}`);
  return ((await r.json()) as { credits: number }).credits;
}

export async function stableGenerate(kind: 'text-to-audio' | 'audio-to-audio', fields: Record<string, string>, audio?: Uint8Array) {
  const f = new FormData();
  f.set('model', STABLE_MODEL); f.set('duration', '8'); f.set('output_format', 'wav');
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  if (audio) f.set('audio', new Blob([audio as BlobPart], { type: 'audio/wav' }), 'source.wav');
  const t0 = performance.now();
  const r = await fetch(`${API}/v2beta/audio/stable-audio/${kind}`, { method: 'POST', headers: { ...auth(), accept: 'application/json' }, body: f });
  const body = (await r.json().catch(() => ({}))) as { id?: string };
  if ((r.status !== 202 && r.status !== 200) || !body.id) throw new Error(`POST ${kind} HTTP ${r.status}: ${JSON.stringify(body).slice(0, 300)}`);
  for (let i = 0; i < 120; i++) {
    await new Promise((res) => setTimeout(res, i < 10 ? 1000 : 2000));
    const g = await fetch(`${API}/v2beta/audio/results/${body.id}`, { headers: { ...auth(), accept: 'audio/*' } });
    if (g.status === 202) continue;
    if (!g.ok) throw new Error(`poll HTTP ${g.status}: ${await g.text()}`);
    return { audio: new Uint8Array(await g.arrayBuffer()), latency_ms: Math.round(performance.now() - t0), id: body.id, seed: g.headers.get('seed'), cost_usd: CREDITS_PER_CALL / 100 };
  }
  throw new Error(`timed out polling ${body.id}`);
}
