-- Newer Supabase projects no longer grant public-schema table privileges to API roles by default.
-- Grant exactly what the RLS policies are written for; RLS still limits every row to its owner.
grant usage on schema public to authenticated, service_role;

grant select on public.instruments, public.patch_versions, public.samples to authenticated;
grant select, insert, delete on public.takes to authenticated;

grant execute on function public.get_my_budget() to authenticated;

-- The Edge Functions use the service role.
grant select, insert, update, delete on
  public.instruments, public.patch_versions, public.takes, public.samples,
  public.budget_config, public.budget_counters, public.guest_budgets, public.generation_ledger
  to service_role;
