// Runs the real migrations in PGlite (Postgres in WASM) with a minimal Supabase shim
// (auth.uid(), roles, storage schema) and exercises budget/idempotency + RLS behavior.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const MIGRATIONS = join(__dirname, '..', 'migrations');

const SHIM = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create schema storage;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as
  $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
grant usage on schema public, auth, storage to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant all on storage.objects to authenticated;
-- Supabase's default privileges on public
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const PATCH = { schema_version: 1, engine: 'soundbench-fm/1', name: 'Glass Tines', description: 'x', params: { gain_db: 0 } };

let db: PGlite;

async function one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
  const r = await db.query<T>(sql, params);
  return r.rows[0];
}

/** Run as a signed-in client (authenticated role, RLS applies). */
async function asUser<T>(uid: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false);`);
  try {
    return await fn();
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`);
  }
}

const reserve = (owner: string, key: string, hash = 'h', presenter = false, action = 'generate') =>
  one<{ r: { status: string; ledger_id?: string; pool?: string; response?: unknown; budget: Record<string, number> } }>(
    `select public.reserve_generation($1, $2, $3, $4, $5) as r`,
    [owner, key, action, hash, presenter],
  ).then((x) => x.r);

const finalizeGenerate = (ledger: string) =>
  one<{ r: { instrument: { id: string }; version: { id: string; status: string; version_number: number }; budget: Record<string, number> } }>(
    `select public.finalize_generation($1, null, 'glassy electric piano', null, null, $2::jsonb, 'fixture', 'fixture-keywords/1', 12, 0) as r`,
    [ledger, JSON.stringify(PATCH)],
  ).then((x) => x.r);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SHIM);
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
  }
  await db.exec(`insert into auth.users values ('${A}'), ('${B}');`);
});

describe('budget + idempotency (SQL)', () => {
  it('reserve -> finalize creates instrument + kept v1, dedups by key', async () => {
    const r = await reserve(A, 'key-gen-0001');
    expect(r.status).toBe('reserved');
    expect(r.budget.guest_remaining).toBe(2);
    expect((await reserve(A, 'key-gen-0001')).status).toBe('in_flight');
    const res = await finalizeGenerate(r.ledger_id!);
    expect(res.version).toMatchObject({ version_number: 1, status: 'kept' });
    const dup = await reserve(A, 'key-gen-0001');
    expect(dup.status).toBe('duplicate');
    expect((dup.response as { version: { id: string } }).version.id).toBe(res.version.id);
    expect(dup.budget.guest_remaining).toBe(2); // not charged twice
    expect((await reserve(A, 'key-gen-0001', 'other-hash')).status).toBe('mismatch');
    const inst = await one<{ current_version_id: string }>(`select current_version_id from public.instruments where id = $1`, [res.instrument.id]);
    expect(inst.current_version_id).toBe(res.version.id);
  });

  it('release refunds; retry with the same key charges again once', async () => {
    const r = await reserve(A, 'key-fail-0001');
    expect(r.budget.guest_remaining).toBe(1);
    const after = await one<{ b: Record<string, number> }>(`select public.release_generation($1, 'provider down') as b`, [r.ledger_id]);
    expect(after.b.guest_remaining).toBe(2);
    const retry = await reserve(A, 'key-fail-0001');
    expect(retry.status).toBe('reserved');
    expect(retry.ledger_id).toBe(r.ledger_id);
    await db.query(`select public.release_generation($1)`, [retry.ledger_id]);
  });

  it('guest exhaustion -> presenter pool still works; global exhaustion blocks other guests', async () => {
    for (const k of ['key-a-000002', 'key-a-000003']) {
      const r = await reserve(A, k);
      await finalizeGenerate(r.ledger_id!);
    }
    const ex = await reserve(A, 'key-a-000004');
    expect(ex).toMatchObject({ status: 'exhausted', pool: 'guest' });
    expect(ex.budget.guest_remaining).toBe(0);

    const p = await reserve(A, 'key-pres-0001', 'h', true);
    expect(p).toMatchObject({ status: 'reserved', pool: 'presenter' });
    expect(p.budget.presenter_remaining).toBe(9);
    await db.query(`select public.release_generation($1)`, [p.ledger_id]);

    await db.exec(`update public.budget_config set global_limit = 3`);
    expect(await reserve(B, 'key-b-000001')).toMatchObject({ status: 'exhausted', pool: 'global' });
    await db.exec(`update public.budget_config set global_limit = 150`);
    const b = await reserve(B, 'key-b-000001');
    expect(b.status).toBe('reserved');
    expect(b.budget.guest_remaining).toBe(2); // B's own allowance is independent of A's
    await db.query(`select public.release_generation($1)`, [b.ledger_id]);
  });

  it('stale reservations are refunded on the next reserve', async () => {
    const r = await reserve(B, 'key-stale-001');
    expect(r.budget.guest_remaining).toBe(2);
    await db.query(`update public.generation_ledger set reserved_at = now() - interval '10 minutes' where id = $1`, [r.ledger_id]);
    const next = await reserve(B, 'key-stale-002');
    expect(next.budget.guest_remaining).toBe(2); // stale one refunded, new one charged
    const stale = await one<{ status: string }>(`select status from public.generation_ledger where id = $1`, [r.ledger_id]);
    expect(stale.status).toBe('released');
    await expect(
      db.query(`select public.finalize_generation($1, null, 'x', null, null, '{}'::jsonb, 'f', 'm', 1, 0)`, [r.ledger_id]),
    ).rejects.toThrow(/not active/);
    await db.query(`select public.release_generation($1)`, [next.ledger_id]);
  });

  it('refine finalize creates a candidate with version_number + 1', async () => {
    const g = await finalizeGenerate((await reserve(B, 'key-b-gen-01')).ledger_id!);
    const r = await reserve(B, 'key-b-ref-01', 'h', false, 'refine');
    const res = await one<{ r: { version: { version_number: number; status: string; parent_version_id: string } } }>(
      `select public.finalize_generation($1, $2, null, $3, 'shorter tail', $4::jsonb, 'fixture', 'm', 5, 0) as r`,
      [r.ledger_id, g.instrument.id, g.version.id, JSON.stringify(PATCH)],
    );
    expect(res.r.version).toMatchObject({ version_number: 2, status: 'candidate', parent_version_id: g.version.id });
  });
});

describe('RLS + immutability', () => {
  it('owners read only their own rows and cannot write instruments/versions', async () => {
    const counts = await asUser(A, () => one<{ a: number; b: number }>(
      `select (select count(*)::int from public.instruments) as a,
              (select count(*)::int from public.instruments where owner_id = '${B}') as b`,
    ));
    expect(counts.a).toBeGreaterThan(0);
    expect(counts.b).toBe(0);
    await expect(asUser(A, () => db.query(`insert into public.instruments (owner_id, name, brief) values ('${A}', 'x', 'y')`))).rejects.toThrow();
    await expect(asUser(A, () => db.query(`update public.patch_versions set status = 'kept'`))).rejects.toThrow();
  });

  it('clients cannot call the budget functions directly but can read their credits', async () => {
    await expect(asUser(A, () => reserve(A, 'key-hack-0001'))).rejects.toThrow(/permission denied/);
    await expect(asUser(A, () => db.query(`select public.release_generation(gen_random_uuid())`))).rejects.toThrow(/permission denied/);
    const b = await asUser(A, () => one<{ b: Record<string, number> }>(`select public.get_my_budget() as b`));
    expect(b.b).toMatchObject({ guest_remaining: 0, guest_limit: 3 });
    await expect(asUser(A, () => db.query(`select * from public.generation_ledger`))).rejects.toThrow(/permission denied/);
  });

  it('set_version_status keeps own candidates only; patch JSON is immutable', async () => {
    const cand = await one<{ id: string; instrument_id: string }>(
      `select id, instrument_id from public.patch_versions where owner_id = '${B}' and status = 'candidate' limit 1`,
    );
    await expect(asUser(A, () => db.query(`select public.set_version_status($1, 'kept')`, [cand.id]))).rejects.toThrow(/not found/);
    await asUser(B, () => db.query(`select public.set_version_status($1, 'kept')`, [cand.id]));
    const inst = await one<{ current_version_id: string }>(`select current_version_id from public.instruments where id = $1`, [cand.instrument_id]);
    expect(inst.current_version_id).toBe(cand.id);
    await expect(asUser(B, () => db.query(`select public.set_version_status($1, 'discarded')`, [cand.id]))).rejects.toThrow();
    // even the service role / owner cannot mutate a patch
    await expect(db.query(`update public.patch_versions set patch = '{}'::jsonb where id = $1`, [cand.id])).rejects.toThrow(/immutable/);
  });

  it('takes: insert only against own versions; storage path must be in own folder', async () => {
    const own = await one<{ id: string; instrument_id: string }>(`select id, instrument_id from public.patch_versions where owner_id = '${A}' limit 1`);
    const other = await one<{ id: string; instrument_id: string }>(`select id, instrument_id from public.patch_versions where owner_id = '${B}' limit 1`);
    await asUser(A, () =>
      db.query(
        `insert into public.takes (instrument_id, version_id, name, midi_events, duration_s, storage_path) values ($1, $2, 'Take 01', '[]', 1.5, $3)`,
        [own.instrument_id, own.id, `${A}/t1.wav`],
      ),
    );
    await expect(
      asUser(A, () =>
        db.query(`insert into public.takes (instrument_id, version_id, name, duration_s) values ($1, $2, 'Take 01', 1)`, [other.instrument_id, other.id]),
      ),
    ).rejects.toThrow();
    await expect(
      asUser(A, () =>
        db.query(`insert into public.takes (instrument_id, version_id, name, duration_s, storage_path) values ($1, $2, 'T', 1, $3)`, [
          own.instrument_id, own.id, `${B}/evil.wav`,
        ]),
      ),
    ).rejects.toThrow();
    await asUser(A, () => db.query(`insert into storage.objects (bucket_id, name) values ('takes', '${A}/t1.wav')`));
    await expect(asUser(A, () => db.query(`insert into storage.objects (bucket_id, name) values ('takes', '${B}/x.wav')`))).rejects.toThrow();
    const seen = await asUser(B, () => one<{ n: number }>(`select count(*)::int as n from storage.objects`));
    expect(seen.n).toBe(0);
  });
});

describe('stable-audio samples', () => {
  const C = '00000000-0000-4000-8000-00000000000c';
  const finalizeSample = (ledger: string, id: string, parent: string | null) =>
    db.query<{ r: { sample: { id: string; parent_sample_id: string | null; cost_usd: string } } }>(
      `select public.finalize_sample($1, $2, $3, 'glassy note', 8, 42, $4, $5, 'audio/wav', 1000, 'stability', 'stable-audio-3', 900, 8, 0.08) as r`,
      [ledger, id, parent, parent ? 0.5 : null, `${C}/${id}.wav`],
    ).then((x) => x.rows[0].r);

  it('shares the credit cap with patch generation, dedups, and is immutable/owner-only', async () => {
    await db.exec(`insert into auth.users values ('${C}')`);
    const r1 = await reserve(C, 'key-sa-000001', 'h', false, 'text_to_audio');
    expect(r1.status).toBe('reserved');
    const s1 = await finalizeSample(r1.ledger_id!, '10000000-0000-4000-8000-000000000001', null);
    expect(s1.sample.parent_sample_id).toBeNull();
    expect((await reserve(C, 'key-sa-000001', 'h', false, 'text_to_audio')).status).toBe('duplicate');

    const r2 = await reserve(C, 'key-sa-000002', 'h', false, 'audio_to_audio');
    const s2 = await finalizeSample(r2.ledger_id!, '10000000-0000-4000-8000-000000000002', s1.sample.id);
    expect(s2.sample.parent_sample_id).toBe(s1.sample.id);

    const r3 = await reserve(C, 'key-gen-c00001'); // a patch generation uses the 3rd credit
    await finalizeGenerate(r3.ledger_id!);
    expect(await reserve(C, 'key-sa-000003', 'h', false, 'text_to_audio')).toMatchObject({ status: 'exhausted', pool: 'guest' });

    await expect(db.query(`update public.samples set storage_path = 'x' where id = $1`, [s1.sample.id])).rejects.toThrow(/immutable/);
    expect((await asUser(C, () => one<{ n: number }>(`select count(*)::int as n from public.samples`))).n).toBe(2);
    expect((await asUser(A, () => one<{ n: number }>(`select count(*)::int as n from public.samples`))).n).toBe(0);
    await expect(asUser(C, () => db.query(`select public.finalize_sample(gen_random_uuid(), gen_random_uuid(), null, 'p', 1, 1, null, 'x', 'a', 1, 'p', 'm', 1, 1, 1)`))).rejects.toThrow(/permission denied/);
  });

  it('a refused provider call releases the reservation', async () => {
    const D = '00000000-0000-4000-8000-00000000000d';
    await db.exec(`insert into auth.users values ('${D}')`);
    const r = await reserve(D, 'key-sa-fail01', 'h', false, 'text_to_audio');
    const b = await one<{ b: Record<string, number> }>(`select public.release_generation($1, 'stability 402') as b`, [r.ledger_id]);
    expect(b.b.guest_remaining).toBe(3);
  });
});
