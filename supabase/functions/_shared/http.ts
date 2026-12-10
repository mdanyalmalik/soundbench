// Shared helpers for Soundbench Edge Functions: CORS, JSON errors, auth, hashing.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type',
  'access-control-allow-methods': 'POST, OPTIONS',
};

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });

export const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  json(status, { error: { code, message, ...extra } });

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function sha256(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function adminClient(): SupabaseClient {
  return createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** Returns the caller's user id from the Bearer JWT, or a 401 Response. */
export async function requireUser(req: Request, admin: SupabaseClient): Promise<string | Response> {
  const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!jwt) return fail(401, 'unauthenticated', 'Sign in required');
  const { data, error } = await admin.auth.getUser(jwt);
  if (error || !data.user) return fail(401, 'unauthenticated', 'Invalid or expired session');
  return data.user.id;
}

/** Presenter pool gate: the client sends the code; only the server knows PRESENTER_CODE. */
export function presenterAllowed(code: string | undefined) {
  const expected = Deno.env.get('PRESENTER_CODE') ?? '';
  return !!expected && safeEqual(expected, code ?? '');
}

export type Reservation =
  | { status: 'reserved'; ledger_id: string; pool: string; budget: Record<string, number> }
  | { status: 'duplicate'; response: Record<string, unknown>; budget: Record<string, number> }
  | { status: 'in_flight' | 'mismatch'; budget: Record<string, number> }
  | { status: 'exhausted'; pool: string; budget: Record<string, number> };

/** reserve_generation wrapper. Returns the reservation, or a ready error Response. */
export async function reserve(
  admin: SupabaseClient,
  args: { owner: string; key: string; action: string; requestHash: string; presenter: boolean },
): Promise<Reservation | Response> {
  const { data, error } = await admin.rpc('reserve_generation', {
    p_owner: args.owner,
    p_key: args.key,
    p_action: args.action,
    p_request_hash: args.requestHash,
    p_presenter: args.presenter,
  });
  if (error) return fail(500, 'internal', `reserve failed: ${error.message}`);
  const r = data as Reservation;
  if (r.status === 'in_flight') return fail(409, 'in_flight', 'This request is still running');
  if (r.status === 'mismatch') return fail(400, 'invalid_request', 'idempotency_key was already used for a different request');
  if (r.status === 'exhausted')
    return fail(402, 'budget_exhausted', `${r.pool} generation budget exhausted`, { pool: r.pool, budget: r.budget });
  return r;
}

export async function release(admin: SupabaseClient, ledgerId: string, error: string) {
  await admin.rpc('release_generation', { p_ledger_id: ledgerId, p_error: error });
}
