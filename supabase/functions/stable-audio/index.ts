// Supabase Edge Function `stable-audio` — CONTRACT §5.
// Actions: text_to_audio | audio_to_audio. One demo credit per call through the same
// reserve -> provider -> finalize | release path as `patch`. Audio lands in the private
// `samples` bucket at {user_id}/{sample_id}.wav; the response carries a signed URL.
import { CORS, UUID, adminClient, fail, json, presenterAllowed, release, requireUser, reserve, sha256 } from '../_shared/http.ts';
import { fixtureAudio } from './fixtureAudio.ts';
import {
  A2A_MIN_INPUT_S,
  MAX_DURATION_S,
  StabilityError,
  audioToAudio,
  defaultModel,
  randomSeed,
  textToAudio,
  wavDurationS,
  type StabilityAudio,
} from './stabilityClient.ts';

type Body = {
  action?: string;
  idempotency_key?: string;
  prompt?: string;
  duration_s?: number;
  seed?: number;
  source_sample_id?: string;
  strength?: number;
  use_presenter_credit?: boolean;
  presenter_code?: string;
};

const SIGNED_URL_TTL_S = 3600;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return fail(405, 'invalid_request', 'POST only');

  const admin = adminClient();
  const uid = await requireUser(req, admin);
  if (uid instanceof Response) return uid;

  let body: Body;
  try {
    body = await req.json();
  } catch {
    return fail(400, 'invalid_request', 'Body must be JSON');
  }
  const action = body.action;
  if (action !== 'text_to_audio' && action !== 'audio_to_audio')
    return fail(400, 'invalid_request', 'action must be text_to_audio|audio_to_audio');
  const key = body.idempotency_key ?? '';
  if (key.length < 8 || key.length > 100) return fail(400, 'invalid_request', 'idempotency_key required (8–100 chars)');
  const prompt = (body.prompt ?? '').trim();
  if (!prompt || prompt.length > 2000) return fail(400, 'invalid_request', 'prompt required (≤ 2000 chars)');
  const duration = num(body.duration_s);
  if (duration !== undefined && (duration < 1 || duration > MAX_DURATION_S))
    return fail(400, 'invalid_request', `duration_s must be 1–${MAX_DURATION_S}`);
  const seedIn = num(body.seed);
  if (seedIn !== undefined && (!Number.isInteger(seedIn) || seedIn < 0 || seedIn > 4294967294))
    return fail(400, 'invalid_request', 'seed must be an integer 0–4294967294');
  const strength = num(body.strength) ?? (Number(Deno.env.get('STABLE_AUDIO_A2A_STRENGTH')) || 0.5);
  if (strength < 0 || strength > 1) return fail(400, 'invalid_request', 'strength must be 0–1');
  const presenter = !!body.use_presenter_credit;
  if (presenter && !presenterAllowed(body.presenter_code)) return fail(403, 'presenter_denied', 'Presenter code not recognized');

  // Validate the source before charging.
  let source: { id: string; storage_path: string; duration_s: number | null; mime_type: string } | null = null;
  if (action === 'audio_to_audio') {
    if (!UUID.test(body.source_sample_id ?? '')) return fail(400, 'invalid_request', 'source_sample_id required');
    const { data } = await admin
      .from('samples')
      .select('id, storage_path, duration_s, mime_type')
      .eq('id', body.source_sample_id!)
      .eq('owner_id', uid)
      .maybeSingle();
    if (!data) return fail(400, 'invalid_request', 'Unknown source sample');
    if (data.duration_s != null && (data.duration_s < A2A_MIN_INPUT_S || data.duration_s > MAX_DURATION_S))
      return fail(400, 'invalid_request', `source audio must be ${A2A_MIN_INPUT_S}–${MAX_DURATION_S} s long`);
    source = data;
  }

  const sign = async (path: string) => {
    const { data } = await admin.storage.from('samples').createSignedUrl(path, SIGNED_URL_TTL_S);
    return data?.signedUrl ?? null;
  };
  const shape = async (res: { sample: Record<string, unknown>; budget?: unknown }, deduplicated: boolean) => ({
    sample: res.sample,
    signed_url: await sign(res.sample.storage_path as string),
    expires_in: SIGNED_URL_TTL_S,
    latency_ms: res.sample.latency_ms,
    cost_credits: res.sample.cost_credits,
    cost_usd: res.sample.cost_usd,
    model: res.sample.model,
    seed: res.sample.seed,
    budget: res.budget,
    deduplicated,
  });

  const requestHash = await sha256(
    JSON.stringify({ action, prompt, duration: duration ?? null, seed: seedIn ?? null, strength, source: source?.id ?? null }),
  );
  const r = await reserve(admin, { owner: uid, key, action, requestHash, presenter });
  if (r instanceof Response) return r;
  if (r.status === 'duplicate')
    return json(200, await shape({ sample: r.response.sample as Record<string, unknown>, budget: r.budget }, true));
  if (r.status !== 'reserved') return fail(500, 'internal', 'unexpected reservation state');

  const useFixture = (Deno.env.get('STABLE_AUDIO_PROVIDER') ?? 'stability') === 'fixture';
  const apiKey = Deno.env.get('STABILITY_API_KEY') ?? '';
  const sampleId = crypto.randomUUID();
  const seed = seedIn || randomSeed();
  let uploaded: string | null = null;
  const started = performance.now();
  try {
    let audio: StabilityAudio;
    if (useFixture) {
      audio = fixtureAudio({ durationS: duration ?? 8, seed, strength: action === 'audio_to_audio' ? strength : undefined });
    } else {
      if (!apiKey) throw new StabilityError('STABILITY_API_KEY not set');
      const opts = { apiKey, timeoutMs: Number(Deno.env.get('STABLE_AUDIO_TIMEOUT_MS')) || 120_000 };
      if (action === 'text_to_audio') {
        audio = await textToAudio({ prompt, durationS: duration ?? 8, seed }, opts);
      } else {
        const dl = await admin.storage.from('samples').download(source!.storage_path);
        if (dl.error || !dl.data) throw new Error(`source download failed: ${dl.error?.message}`);
        const ext = source!.storage_path.split('.').pop() ?? 'wav';
        audio = await audioToAudio({ prompt, audio: dl.data, filename: `source.${ext}`, strength, seed, durationS: duration }, opts);
      }
    }
    const latency = Math.round(performance.now() - started);
    const path = `${uid}/${sampleId}.${audio.ext}`;
    const up = await admin.storage.from('samples').upload(path, audio.bytes, { contentType: audio.mime, upsert: false });
    if (up.error) throw new Error(`storage upload failed: ${up.error.message}`);
    uploaded = path;
    const { data: res, error } = await admin.rpc('finalize_sample', {
      p_ledger_id: r.ledger_id,
      p_sample_id: sampleId,
      p_parent_sample_id: source?.id ?? null,
      p_prompt: prompt,
      p_duration_s: (audio.ext === 'wav' ? wavDurationS(audio.bytes) : null) ?? duration ?? null,
      p_seed: audio.seed,
      p_strength: action === 'audio_to_audio' ? strength : null,
      p_storage_path: path,
      p_mime_type: audio.mime,
      p_size_bytes: audio.bytes.length,
      p_provider: useFixture ? 'fixture' : 'stability',
      p_model: useFixture ? audio.model : audio.model || defaultModel(),
      p_latency_ms: latency,
      p_cost_credits: audio.costCredits,
      p_cost_usd: audio.costUsd,
    });
    if (error) throw new Error(`finalize failed: ${error.message}`);
    return json(200, await shape(res, false));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (uploaded) await admin.storage.from('samples').remove([uploaded]);
    await release(admin, r.ledger_id, `stable-audio: ${message}`);
    console.error(`[stable-audio] ${action} failed:`, message);
    // Stability 402 = the Stability account is out of credits (distinct from our demo budget).
    const outOfCredits = e instanceof StabilityError && e.status === 402;
    return fail(502, outOfCredits ? 'provider_out_of_credits' : 'provider_error', message, {
      provider: useFixture ? 'fixture' : 'stability',
      status: e instanceof StabilityError ? e.status : undefined,
    });
  }
});
