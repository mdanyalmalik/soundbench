// Supabase Edge Function `patch` — CONTRACT §2 (generate / redo / refine).
// Auth: user JWT (anonymous auth). Budget: reserve -> provider -> finalize | release, all in SQL.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { clampPatch, type Patch } from '../../../src/engine/patch.ts';
import {
  ProviderError,
  acceptModelPatch,
  callProvider,
  estimateCost,
  selectedProvider,
  type ProviderInput,
} from './providers.ts';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type',
  'access-control-allow-methods': 'POST, OPTIONS',
};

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

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  json(status, { error: { code, message, ...extra } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function sha256(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return fail(405, 'invalid_request', 'POST only');

  const url = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  // ---- auth ----
  const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!jwt) return fail(401, 'unauthenticated', 'Sign in required');
  const { data: auth, error: authErr } = await admin.auth.getUser(jwt);
  if (authErr || !auth.user) return fail(401, 'unauthenticated', 'Invalid or expired session');
  const uid = auth.user.id;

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
  if (presenter) {
    const code = Deno.env.get('PRESENTER_CODE') ?? '';
    if (!code || !safeEqual(code, body.presenter_code ?? '')) return fail(403, 'presenter_denied', 'Presenter code not recognized');
  }

  // ---- load context before charging (owner-scoped) ----
  let input: ProviderInput;
  let parentId: string | null = null;
  let base: Patch | undefined;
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
    base = clampPatch(parent.patch);
    if (action === 'refine') input = { kind: 'refine', base, instruction };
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
  const { data: r, error: rErr } = await admin.rpc('reserve_generation', {
    p_owner: uid,
    p_key: key,
    p_action: action,
    p_request_hash: requestHash,
    p_presenter: presenter,
  });
  if (rErr) return fail(500, 'internal', `reserve failed: ${rErr.message}`);
  switch (r.status) {
    case 'duplicate':
      return json(200, { ...r.response, budget: r.budget, deduplicated: true });
    case 'in_flight':
      return fail(409, 'in_flight', 'This request is still running');
    case 'mismatch':
      return fail(400, 'invalid_request', 'idempotency_key was already used for a different request');
    case 'exhausted':
      return fail(402, 'budget_exhausted', `${r.pool} generation budget exhausted`, { pool: r.pool, budget: r.budget });
  }
  const ledgerId: string = r.ledger_id;

  // ---- provider call, validate, finalize; release on any failure ----
  const provider = selectedProvider();
  const started = performance.now();
  try {
    const out = await callProvider(provider, input);
    const patch = acceptModelPatch(out.draft, base);
    const latency = Math.round(performance.now() - started);
    const { data: res, error: fErr } = await admin.rpc('finalize_generation', {
      p_ledger_id: ledgerId,
      p_instrument_id: action === 'generate' ? null : body.instrument_id,
      p_brief: action === 'generate' ? brief : null,
      p_parent_version_id: parentId,
      p_instruction: action === 'refine' ? instruction : null,
      p_patch: patch,
      p_provider: out.provider,
      p_model: out.model,
      p_latency_ms: latency,
      p_cost_usd: estimateCost(out),
    });
    if (fErr) throw new Error(`finalize failed: ${fErr.message}`);
    return json(200, res);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await admin.rpc('release_generation', { p_ledger_id: ledgerId, p_error: `${provider}: ${message}` });
    console.error(`[patch] ${action} via ${provider} failed:`, message);
    return fail(502, 'provider_error', e instanceof ProviderError ? message : 'Generation failed', { provider });
  }
});
