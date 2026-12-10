// Supabase Edge Function `patch` — CONTRACT §2 (generate / redo / refine).
// Auth: user JWT (anonymous auth). Budget: reserve -> provider -> finalize | release, all in SQL.
import { clampPatch, isSamplerPatch, validateAnyPatch, type AnyPatch, type Patch, type SamplerPatch } from '../../../src/engine/patch.ts';
import { hybridGenerate, hybridRefine, type HybridDeps } from './hybrid.ts';
import { CORS, UUID, adminClient, fail, json, presenterAllowed, release, requireUser, reserve, sha256 } from '../_shared/http.ts';
import {
  ProviderError,
  acceptModelPatch,
  callProvider,
  estimateCost,
  selectedProvider,
  type ProviderInput,
} from './providers.ts';

type Body = {
  action?: string;
  idempotency_key?: string;
  instrument_id?: string;
  brief?: string;
  instruction?: string;
  base_version_id?: string;
  use_presenter_credit?: boolean;
  presenter_code?: string;
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return fail(405, 'invalid_request', 'POST only');

  const admin = adminClient();
  const uid = await requireUser(req, admin);
  if (uid instanceof Response) return uid;

  // ---- validate request ----
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return fail(400, 'invalid_request', 'Body must be JSON');
  }
  const action = body.action;
  if (action !== 'generate' && action !== 'redo' && action !== 'refine') return fail(400, 'invalid_request', 'action must be generate|redo|refine');
  const key = body.idempotency_key ?? '';
  if (key.length < 8 || key.length > 100) return fail(400, 'invalid_request', 'idempotency_key required (8–100 chars)');
  const brief = (body.brief ?? '').trim();
  const instruction = (body.instruction ?? '').trim();
  if (action === 'generate' && (!brief || brief.length > 500)) return fail(400, 'invalid_request', 'brief required (≤ 500 chars)');
  if (action !== 'generate' && !UUID.test(body.instrument_id ?? '')) return fail(400, 'invalid_request', 'instrument_id required');
  if (action === 'refine' && (!instruction || instruction.length > 500 || !UUID.test(body.base_version_id ?? '')))
    return fail(400, 'invalid_request', 'instruction (≤ 500 chars) and base_version_id required');

  const presenter = !!body.use_presenter_credit;
  if (presenter && !presenterAllowed(body.presenter_code)) return fail(403, 'presenter_denied', 'Presenter code not recognized');

  // ---- load context before charging (owner-scoped) ----
  let input: ProviderInput;
  let parentId: string | null = null;
  let base: Patch | undefined;
  let samplerBase: SamplerPatch | undefined;
  if (action === 'generate') {
    input = { kind: 'generate', brief, variant: 0 };
  } else {
    const { data: inst } = await admin
      .from('instruments')
      .select('id, brief, current_version_id')
      .eq('id', body.instrument_id!)
      .eq('owner_id', uid)
      .maybeSingle();
    if (!inst) return fail(400, 'invalid_request', 'Unknown instrument');
    parentId = action === 'refine' ? body.base_version_id! : inst.current_version_id;
    const { data: parent } = await admin
      .from('patch_versions')
      .select('id, patch')
      .eq('id', parentId)
      .eq('instrument_id', inst.id)
      .maybeSingle();
    if (!parent) return fail(400, 'invalid_request', 'Unknown base version');
    let parentPatch: AnyPatch | null = null;
    if (isSamplerPatch(parent.patch)) {
      const v = validateAnyPatch(parent.patch);
      if (!v.ok || !isSamplerPatch(v.patch)) return fail(400, 'invalid_request', 'Base version has an invalid sampler patch');
      samplerBase = v.patch;
      parentPatch = samplerBase;
    }
    base = parentPatch ? undefined : clampPatch(parent.patch);
    if (action === 'refine') input = samplerBase ? { kind: 'refine', base: clampPatch({}), instruction } : { kind: 'refine', base: base!, instruction };
    else {
      const { count } = await admin
        .from('patch_versions')
        .select('id', { count: 'exact', head: true })
        .eq('instrument_id', inst.id)
        .eq('action', 'redo');
      input = { kind: 'generate', brief: inst.brief, variant: (count ?? 0) + 1 };
    }
  }

  // ---- reserve (atomic budget + idempotency) ----
  const requestHash = await sha256(
    JSON.stringify({ action, brief, instruction, instrument_id: body.instrument_id ?? null, base_version_id: body.base_version_id ?? null }),
  );
  const r = await reserve(admin, { owner: uid, key, action, requestHash, presenter });
  if (r instanceof Response) return r;
  if (r.status === 'duplicate') return json(200, { ...r.response, budget: r.budget, deduplicated: true });
  if (r.status !== 'reserved') return fail(500, 'internal', 'unexpected reservation state');
  const ledgerId: string = r.ledger_id;

  // ---- provider call, validate, finalize; release on any failure ----
  // hybrid (production): generate/redo -> Astra + Stable Audio; refine on a sampler base -> Astra sampler params;
  // refine on an FM (v1) base keeps the Astra FM flow. Other providers keep their v1 behavior.
  const selected = selectedProvider();
  const useHybrid = samplerBase ? action === 'refine' || selected === 'hybrid' : selected === 'hybrid' && action !== 'refine';
  const provider = useHybrid ? 'hybrid' : selected === 'hybrid' ? 'astra' : selected;
  const started = performance.now();
  try {
    let patch: AnyPatch, outProvider: string, outModel: string, cost: number | null;
    if (useHybrid) {
      const deps = hybridDeps(admin, uid);
      const out =
        action === 'refine' && samplerBase
          ? await hybridRefine(samplerBase, instruction, deps)
          : await hybridGenerate(uid, input.kind === 'generate' ? input.brief : brief, input.kind === 'generate' ? input.variant : 0, deps);
      patch = out.patch;
      outProvider = out.provider;
      outModel = out.model;
      cost = Math.round(out.costUsd * 1e6) / 1e6;
    } else {
      const out = await callProvider(provider, input);
      patch = acceptModelPatch(out.draft, base);
      outProvider = out.provider;
      outModel = out.model;
      cost = estimateCost(out);
    }
    const latency = Math.round(performance.now() - started);
    const { data: res, error: fErr } = await admin.rpc('finalize_generation', {
      p_ledger_id: ledgerId,
      p_instrument_id: action === 'generate' ? null : body.instrument_id,
      p_brief: action === 'generate' ? brief : null,
      p_parent_version_id: parentId,
      p_instruction: action === 'refine' ? instruction : null,
      p_patch: patch,
      p_provider: outProvider,
      p_model: outModel,
      p_latency_ms: latency,
      p_cost_usd: cost,
    });
    if (fErr) throw new Error(`finalize failed: ${fErr.message}`);
    return json(200, res);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await release(admin, ledgerId, `${provider}: ${message}`);
    console.error(`[patch] ${action} via ${provider} failed:`, message);
    if (e instanceof ProviderError && e.code !== 'provider_error') return fail(503, e.code, message, { provider });
    return fail(502, 'provider_error', e instanceof ProviderError ? message : 'Generation failed', { provider });
  }
});

function hybridDeps(admin: ReturnType<typeof adminClient>, uid: string): HybridDeps {
  return {
    async storeSample(s) {
      const up = await admin.storage.from('samples').upload(s.objectPath, new Blob([s.bytes as BlobPart], { type: s.mime }), {
        contentType: s.mime,
        upsert: false,
      });
      if (up.error) throw new Error(`sample upload failed: ${up.error.message}`);
      const { error } = await admin.from('samples').insert({
        id: s.id,
        owner_id: uid,
        action: 'text_to_audio',
        prompt: s.prompt,
        duration_s: 8,
        seed: s.seed,
        storage_path: s.objectPath,
        mime_type: s.mime,
        size_bytes: s.bytes.length,
        provider: 'stable-audio',
        model: 'stable-audio-3',
        latency_ms: s.latencyMs,
        cost_credits: 8,
        cost_usd: s.costUsd,
      });
      if (error) throw new Error(`sample row insert failed: ${error.message}`);
    },
    async loadSample(objectPath) {
      const { data, error } = await admin.storage.from('samples').download(objectPath);
      if (error || !data) throw new Error(`sample download failed: ${error?.message ?? 'no data'}`);
      return await data.arrayBuffer();
    },
  };
}
