begin;
create table public.matching_jobs (
  id uuid primary key default gen_random_uuid(),
  user_a uuid not null references auth.users(id),
  user_b uuid not null references auth.users(id),
  gate_a text not null check (gate_a in ('pass', 'fail', 'unknown')),
  gate_b text not null check (gate_b in ('pass', 'fail', 'unknown')),
  desire_a double precision check (desire_a between 0 and 1),
  desire_b double precision check (desire_b between 0 and 1),
  eligible boolean,
  score double precision check (score between 0 and 1),
  status text not null default 'pending' check (status in ('pending', 'completed')),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  check (user_a <> user_b),
  check (gate_a <> 'pass' or gate_b <> 'pass' or (desire_a is not null and desire_b is not null)),
  check ((status = 'pending' and eligible is null and score is null and completed_at is null)
    or (status = 'completed' and eligible is not null and completed_at is not null
      and ((eligible and score is not null) or (not eligible and score is null))))
);
alter table public.matching_jobs enable row level security;
revoke all on public.matching_jobs from public, anon, authenticated;
grant select, insert, update on public.matching_jobs to service_role;
commit;
