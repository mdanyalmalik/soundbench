-- Generation budget: per-guest + global pools, a reserved presenter pool, and idempotency.
-- Flow (called by the `patch` Edge Function with the service role):
--   reserve_generation  -> before the provider call; atomically checks + charges the pool
--   finalize_generation -> on success; writes instrument/version rows + stores the response
--   release_generation  -> on any failure; refunds the charge
-- Same (owner, idempotency_key) after finalize returns the stored response (no second charge);
-- while still reserved it reports in_flight (HTTP 409). Reservations older than
-- budget_config.stale_after are treated as crashed and refunded on the next reserve.
-- Playback/record/export never touch any of this.

create table public.budget_config (
  id boolean primary key default true check (id),
  guest_limit int not null default 3 check (guest_limit >= 0),
  global_limit int not null default 150 check (global_limit >= 0),
  presenter_limit int not null default 10 check (presenter_limit >= 0),
  stale_after interval not null default interval '2 minutes'
);
insert into public.budget_config default values;

create table public.budget_counters (
  pool text primary key check (pool in ('global', 'presenter')),
  used int not null default 0 check (used >= 0)
);
insert into public.budget_counters (pool) values ('global'), ('presenter');

create table public.guest_budgets (
  owner_id uuid primary key references auth.users (id) on delete cascade,
  used int not null default 0 check (used >= 0)
);

create table public.generation_ledger (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 100),
  action text not null check (action in ('generate', 'redo', 'refine')),
  request_hash text not null,
  pool text not null check (pool in ('guest', 'presenter')),
  status text not null check (status in ('reserved', 'finalized', 'released')),
  response jsonb,
  error text,
  provider text,
  model text,
  latency_ms int,
  cost_usd numeric(12, 6),
  reserved_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, idempotency_key)
);
create index generation_ledger_reserved_idx on public.generation_ledger (reserved_at) where status = 'reserved';

-- Budget tables are server-only: RLS on, no policies, no grants.
alter table public.budget_config enable row level security;
alter table public.budget_counters enable row level security;
alter table public.guest_budgets enable row level security;
alter table public.generation_ledger enable row level security;
revoke all on public.budget_config, public.budget_counters, public.guest_budgets, public.generation_ledger
  from anon, authenticated;

-- ---------- helpers ----------
create function public.budget_snapshot(p_owner uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'guest_remaining', greatest(0, c.guest_limit - coalesce((select used from public.guest_budgets where owner_id = p_owner), 0)),
    'guest_limit', c.guest_limit,
    'global_remaining', greatest(0, c.global_limit - (select used from public.budget_counters where pool = 'global')),
    'presenter_remaining', greatest(0, c.presenter_limit - (select used from public.budget_counters where pool = 'presenter'))
  )
  from public.budget_config c where c.id;
$$;

-- Refund one ledger row's charge. Caller must already hold the counter locks.
create function public._refund(p_row public.generation_ledger) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_row.pool = 'presenter' then
    update public.budget_counters set used = greatest(0, used - 1) where pool = 'presenter';
  else
    update public.budget_counters set used = greatest(0, used - 1) where pool = 'global';
    update public.guest_budgets set used = greatest(0, used - 1) where owner_id = p_row.owner_id;
  end if;
end $$;

-- Lock order everywhere: budget_counters(global), budget_counters(presenter), guest_budgets, ledger.
create function public._lock_counters() returns void
language sql security definer set search_path = '' as $$
  select 1 from public.budget_counters order by pool for update;
$$;

create function public._sweep_stale() returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.generation_ledger;
  stale interval := (select stale_after from public.budget_config where id);
begin
  for r in
    update public.generation_ledger
       set status = 'released', error = 'stale reservation', updated_at = now()
     where status = 'reserved' and reserved_at < now() - stale
    returning *
  loop
    perform public._refund(r);
  end loop;
end $$;

-- ---------- reserve ----------
-- Returns jsonb: {status: reserved|duplicate|in_flight|exhausted|mismatch, ledger_id?, response?, pool?, budget}
create function public.reserve_generation(
  p_owner uuid,
  p_key text,
  p_action text,
  p_request_hash text,
  p_presenter boolean default false
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  cfg public.budget_config;
  existing public.generation_ledger;
  g_used int;
  glob_used int;
  pres_used int;
  v_pool text := case when p_presenter then 'presenter' else 'guest' end;
  v_id uuid;
begin
  select * into cfg from public.budget_config where id;
  perform public._lock_counters();
  perform public._sweep_stale();

  select * into existing from public.generation_ledger
   where owner_id = p_owner and idempotency_key = p_key for update;
  if found then
    if existing.request_hash <> p_request_hash then
      return jsonb_build_object('status', 'mismatch', 'budget', public.budget_snapshot(p_owner));
    elsif existing.status = 'finalized' then
      return jsonb_build_object('status', 'duplicate', 'response', existing.response, 'budget', public.budget_snapshot(p_owner));
    elsif existing.status = 'reserved' then
      return jsonb_build_object('status', 'in_flight', 'budget', public.budget_snapshot(p_owner));
    end if;
    -- released: a retry of a failed attempt; charge again below and reuse the row.
  end if;

  select used into glob_used from public.budget_counters where pool = 'global';
  select used into pres_used from public.budget_counters where pool = 'presenter';
  insert into public.guest_budgets (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select used into g_used from public.guest_budgets where owner_id = p_owner for update;

  if p_presenter then
    if pres_used >= cfg.presenter_limit then
      return jsonb_build_object('status', 'exhausted', 'pool', 'presenter', 'budget', public.budget_snapshot(p_owner));
    end if;
    update public.budget_counters set used = used + 1 where pool = 'presenter';
  else
    if g_used >= cfg.guest_limit then
      return jsonb_build_object('status', 'exhausted', 'pool', 'guest', 'budget', public.budget_snapshot(p_owner));
    end if;
    if glob_used >= cfg.global_limit then
      return jsonb_build_object('status', 'exhausted', 'pool', 'global', 'budget', public.budget_snapshot(p_owner));
    end if;
    update public.budget_counters set used = used + 1 where pool = 'global';
    update public.guest_budgets set used = used + 1 where owner_id = p_owner;
  end if;

  if existing.id is not null then
    update public.generation_ledger
       set status = 'reserved', pool = v_pool, error = null, response = null, reserved_at = now(), updated_at = now()
     where id = existing.id
    returning id into v_id;
  else
    insert into public.generation_ledger (owner_id, idempotency_key, action, request_hash, pool, status)
    values (p_owner, p_key, p_action, p_request_hash, v_pool, 'reserved')
    returning id into v_id;
  end if;

  return jsonb_build_object('status', 'reserved', 'ledger_id', v_id, 'pool', v_pool, 'budget', public.budget_snapshot(p_owner));
end $$;

-- ---------- release ----------
create function public.release_generation(p_ledger_id uuid, p_error text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.generation_ledger;
begin
  perform public._lock_counters();
  update public.generation_ledger
     set status = 'released', error = left(p_error, 1000), updated_at = now()
   where id = p_ledger_id and status = 'reserved'
  returning * into r;
  if r.id is not null then
    perform public._refund(r);
  end if;
  return public.budget_snapshot(coalesce(r.owner_id, (select owner_id from public.generation_ledger where id = p_ledger_id)));
end $$;

-- ---------- finalize ----------
-- Writes the instrument (generate) and the new version, stores the API response on the
-- ledger row, all in one transaction. Raises if the reservation is no longer active.
create function public.finalize_generation(
  p_ledger_id uuid,
  p_instrument_id uuid,       -- null for generate
  p_brief text,               -- generate only
  p_parent_version_id uuid,   -- null for generate
  p_instruction text,         -- refine only
  p_patch jsonb,
  p_provider text,
  p_model text,
  p_latency_ms int,
  p_cost_usd numeric
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  led public.generation_ledger;
  inst public.instruments;
  ver public.patch_versions;
  v_num int;
  resp jsonb;
begin
  select * into led from public.generation_ledger where id = p_ledger_id for update;
  if led.id is null or led.status <> 'reserved' then
    raise exception 'reservation % is not active', p_ledger_id using errcode = '55000';
  end if;

  if led.action = 'generate' then
    insert into public.instruments (owner_id, name, brief)
    values (led.owner_id, left(coalesce(nullif(trim(p_patch ->> 'name'), ''), 'Untitled'), 80), left(p_brief, 500))
    returning * into inst;
  else
    select * into inst from public.instruments
     where id = p_instrument_id and owner_id = led.owner_id for update;
    if inst.id is null then
      raise exception 'instrument not found' using errcode = 'P0002';
    end if;
    if not exists (select 1 from public.patch_versions where id = p_parent_version_id and instrument_id = inst.id) then
      raise exception 'parent version not found' using errcode = 'P0002';
    end if;
  end if;

  select coalesce(max(version_number), 0) + 1 into v_num from public.patch_versions where instrument_id = inst.id;

  insert into public.patch_versions (
    instrument_id, owner_id, version_number, parent_version_id, action, instruction, patch, status,
    provider, model, latency_ms, cost_usd
  ) values (
    inst.id, led.owner_id, v_num, p_parent_version_id, led.action,
    case when led.action = 'refine' then left(p_instruction, 500) end,
    p_patch, case when led.action = 'generate' then 'kept' else 'candidate' end,
    p_provider, p_model, p_latency_ms, p_cost_usd
  ) returning * into ver;

  if led.action = 'generate' then
    update public.instruments set current_version_id = ver.id where id = inst.id returning * into inst;
  end if;

  resp := jsonb_build_object(
    'instrument', jsonb_build_object('id', inst.id, 'name', inst.name, 'brief', inst.brief, 'created_at', inst.created_at),
    'version', to_jsonb(ver) - 'owner_id',
    'deduplicated', false
  );

  update public.generation_ledger
     set status = 'finalized', response = resp, provider = p_provider, model = p_model,
         latency_ms = p_latency_ms, cost_usd = p_cost_usd, updated_at = now()
   where id = led.id;

  return resp || jsonb_build_object('budget', public.budget_snapshot(led.owner_id));
end $$;

-- Read-only credits for the signed-in user (client calls this at load).
create function public.get_my_budget() returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.budget_snapshot(auth.uid());
$$;

-- Server-only functions: service role only.
revoke execute on function public.budget_snapshot(uuid) from public, anon, authenticated;
revoke execute on function public._refund(public.generation_ledger) from public, anon, authenticated;
revoke execute on function public._lock_counters() from public, anon, authenticated;
revoke execute on function public._sweep_stale() from public, anon, authenticated;
revoke execute on function public.reserve_generation(uuid, text, text, text, boolean) from public, anon, authenticated;
revoke execute on function public.release_generation(uuid, text) from public, anon, authenticated;
revoke execute on function public.finalize_generation(uuid, uuid, text, uuid, text, jsonb, text, text, int, numeric) from public, anon, authenticated;
grant execute on function public.reserve_generation(uuid, text, text, text, boolean) to service_role;
grant execute on function public.release_generation(uuid, text) to service_role;
grant execute on function public.finalize_generation(uuid, uuid, text, uuid, text, jsonb, text, text, int, numeric) to service_role;
grant execute on function public.budget_snapshot(uuid) to service_role;

revoke execute on function public.get_my_budget() from public, anon;
grant execute on function public.get_my_budget() to authenticated;
