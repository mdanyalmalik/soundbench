-- Soundbench core schema: instruments, immutable patch versions, takes, private take storage.
-- Every row is owner-only (auth.uid() = owner_id). Guests use Supabase anonymous auth.
-- Clients may READ their instruments/versions; only the `patch` Edge Function (service role)
-- creates them, so the generation budget cannot be bypassed.

create table public.instruments (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  brief text not null check (char_length(brief) between 1 and 500),
  current_version_id uuid,
  created_at timestamptz not null default now()
);
create index instruments_owner_idx on public.instruments (owner_id, created_at);

create table public.patch_versions (
  id uuid primary key default gen_random_uuid(),
  instrument_id uuid not null references public.instruments (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  version_number int not null check (version_number >= 1),
  parent_version_id uuid references public.patch_versions (id),
  action text not null check (action in ('generate', 'redo', 'refine')),
  instruction text check (char_length(instruction) <= 500),
  patch jsonb not null check (jsonb_typeof(patch) = 'object'),
  status text not null default 'candidate' check (status in ('candidate', 'kept', 'discarded')),
  provider text not null,
  model text not null,
  latency_ms int not null default 0,
  cost_usd numeric(12, 6),
  created_at timestamptz not null default now(),
  unique (instrument_id, version_number)
);
create index patch_versions_owner_idx on public.patch_versions (owner_id, instrument_id);

alter table public.instruments
  add constraint instruments_current_version_fk
  foreign key (current_version_id) references public.patch_versions (id) on delete set null;

-- Patch versions are immutable: only `status` may change, and only candidate -> kept|discarded.
create function public.patch_versions_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (to_jsonb(new) - 'status') is distinct from (to_jsonb(old) - 'status') then
    raise exception 'patch versions are immutable (only status may change)' using errcode = '42501';
  end if;
  if new.status is distinct from old.status and not (old.status = 'candidate' and new.status in ('kept', 'discarded')) then
    raise exception 'invalid status transition % -> %', old.status, new.status using errcode = '22023';
  end if;
  return new;
end $$;

create trigger patch_versions_guard before update on public.patch_versions
  for each row execute function public.patch_versions_guard();

create table public.takes (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  instrument_id uuid not null references public.instruments (id) on delete cascade,
  version_id uuid not null references public.patch_versions (id),
  name text not null check (char_length(name) between 1 and 80),
  midi_events jsonb not null default '[]' check (jsonb_typeof(midi_events) = 'array'),
  duration_s numeric(8, 3) not null check (duration_s >= 0 and duration_s <= 600),
  bpm numeric(6, 2) not null default 92 check (bpm between 20 and 400),
  time_signature text not null default '4/4' check (time_signature ~ '^[0-9]{1,2}/[0-9]{1,2}$'),
  storage_path text,
  created_at timestamptz not null default now(),
  check (storage_path is null or storage_path like owner_id::text || '/%')
);
create index takes_owner_idx on public.takes (owner_id, instrument_id, created_at);

-- ---------- RLS ----------
alter table public.instruments enable row level security;
alter table public.patch_versions enable row level security;
alter table public.takes enable row level security;

create policy "instruments: owner read" on public.instruments
  for select to authenticated using (owner_id = (select auth.uid()));

create policy "patch_versions: owner read" on public.patch_versions
  for select to authenticated using (owner_id = (select auth.uid()));

create policy "takes: owner read" on public.takes
  for select to authenticated using (owner_id = (select auth.uid()));
create policy "takes: owner insert" on public.takes
  for insert to authenticated with check (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.patch_versions v
      where v.id = version_id and v.instrument_id = takes.instrument_id and v.owner_id = (select auth.uid())
    )
  );
create policy "takes: owner delete" on public.takes
  for delete to authenticated using (owner_id = (select auth.uid()));

-- Belt and braces on top of RLS: clients never write instruments/versions directly.
revoke insert, update, delete on public.instruments, public.patch_versions from anon, authenticated;
revoke update on public.takes from anon, authenticated;
revoke all on public.instruments, public.patch_versions, public.takes from anon;

-- Keep / discard a candidate (CONTRACT §2). Owner-checked; moves the current-version pointer.
create function public.set_version_status(p_version_id uuid, p_status text)
returns public.patch_versions
language plpgsql security definer set search_path = '' as $$
declare
  v public.patch_versions;
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if p_status not in ('kept', 'discarded') then
    raise exception 'status must be kept or discarded' using errcode = '22023';
  end if;
  update public.patch_versions
     set status = p_status
   where id = p_version_id and owner_id = auth.uid() and status = 'candidate'
  returning * into v;
  if v.id is null then
    raise exception 'version not found or not a candidate' using errcode = 'P0002';
  end if;
  if p_status = 'kept' then
    update public.instruments set current_version_id = v.id where id = v.instrument_id and owner_id = auth.uid();
  end if;
  return v;
end $$;

revoke execute on function public.set_version_status(uuid, text) from public, anon;
grant execute on function public.set_version_status(uuid, text) to authenticated;

-- ---------- Storage: private bucket `takes`, objects at {user_id}/{take_id}.wav ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('takes', 'takes', false, 104857600, array['audio/wav', 'audio/x-wav', 'audio/wave'])
on conflict (id) do nothing;

create policy "takes bucket: owner read" on storage.objects
  for select to authenticated
  using (bucket_id = 'takes' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "takes bucket: owner insert" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'takes' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "takes bucket: owner delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'takes' and (storage.foldername(name))[1] = (select auth.uid())::text);
