-- 持久化缺资料暂停匹配的续跑任务，避免 API 进程退出时丢失后台工作。
begin;

create schema if not exists private;

create table if not exists public.mvp_match_resume_job (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  match_id uuid not null unique references public.mvp_match(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'running', 'done', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  locked_until timestamptz,
  lock_token uuid,
  rerun_requested boolean not null default false,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint mvp_match_resume_job_lock_check check (
    (status = 'running' and locked_until is not null and lock_token is not null)
    or (status <> 'running' and locked_until is null and lock_token is null)
  )
);

create index if not exists mvp_match_resume_job_pending_idx
  on public.mvp_match_resume_job (next_attempt_at, created_at)
  where status = 'pending';
create index if not exists mvp_match_resume_job_expired_lease_idx
  on public.mvp_match_resume_job (locked_until)
  where status = 'running';

alter table public.mvp_match_resume_job enable row level security;
revoke all on public.mvp_match_resume_job from public, anon, authenticated;
grant all privileges on public.mvp_match_resume_job to service_role;

drop policy if exists mvp_match_resume_job_service_all on public.mvp_match_resume_job;
create policy mvp_match_resume_job_service_all on public.mvp_match_resume_job
  for all to service_role using (true) with check (true);

create or replace function private.p4_enqueue_resume_job(p_match_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.mvp_match_resume_job as existing (match_id, next_attempt_at)
  values (p_match_id, pg_catalog.now() + interval '5 seconds')
  on conflict (match_id) do update
    set status = case when existing.status = 'running' then 'running' else 'pending' end,
        attempts = case when existing.status = 'running' then existing.attempts else 0 end,
        next_attempt_at = case when existing.status = 'running' then existing.next_attempt_at else pg_catalog.now() + interval '5 seconds' end,
        locked_until = case when existing.status = 'running' then existing.locked_until else null end,
        lock_token = case when existing.status = 'running' then existing.lock_token else null end,
        rerun_requested = (existing.status = 'running'),
        last_error = case when existing.status = 'running' then existing.last_error else null end,
        finished_at = null,
        updated_at = pg_catalog.now();
end;
$$;

create or replace function public.p4_enqueue_resume_job(p_match_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_match_id is null then
    raise exception using errcode = '22023', message = 'match id is required';
  end if;
  perform private.p4_enqueue_resume_job(p_match_id);
  return true;
end;
$$;

create or replace function public.p4_claim_resume_job(p_lease_seconds integer default 300)
returns table (match_id uuid, lock_token uuid, attempts integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lease_seconds integer := least(greatest(coalesce(p_lease_seconds, 300), 30), 1800);
begin
  update public.mvp_match_resume_job j
     set status = case when j.rerun_requested then 'pending' else 'failed' end,
         attempts = case when j.rerun_requested then 0 else j.attempts end,
         next_attempt_at = pg_catalog.now(),
         locked_until = null,
         lock_token = null,
         rerun_requested = false,
         last_error = case when j.rerun_requested then null else 'LEASE_EXPIRED' end,
         finished_at = case when j.rerun_requested then null else pg_catalog.now() end,
         updated_at = pg_catalog.now()
   where j.status = 'running'
     and j.locked_until <= pg_catalog.now()
     and j.attempts >= 8;

  return query
  with candidate as (
    select j.id
      from public.mvp_match_resume_job j
     where j.attempts < 8
       and ((j.status = 'pending' and j.next_attempt_at <= pg_catalog.now())
         or (j.status = 'running' and j.locked_until <= pg_catalog.now()))
     order by j.next_attempt_at, j.created_at
     for update skip locked
     limit 1
  )
  update public.mvp_match_resume_job j
     set status = 'running',
         attempts = j.attempts + 1,
         locked_until = pg_catalog.now() + pg_catalog.make_interval(secs => v_lease_seconds),
         lock_token = pg_catalog.gen_random_uuid(),
         updated_at = pg_catalog.now()
    from candidate c
   where j.id = c.id
  returning j.match_id, j.lock_token, j.attempts;
end;
$$;

create or replace function public.p4_finish_resume_job(p_match_id uuid, p_lock_token uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.mvp_match_resume_job j
     set status = case when j.rerun_requested then 'pending' else 'done' end,
         attempts = case when j.rerun_requested then 0 else j.attempts end,
         next_attempt_at = pg_catalog.now(),
         locked_until = null,
         lock_token = null,
         rerun_requested = false,
         last_error = null,
         finished_at = case when j.rerun_requested then null else pg_catalog.now() end,
         updated_at = pg_catalog.now()
   where j.match_id = p_match_id
     and j.status = 'running'
     and j.lock_token = p_lock_token;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function public.p4_retry_resume_job(p_match_id uuid, p_lock_token uuid, p_error_code text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.mvp_match_resume_job j
     set status = case
           when j.rerun_requested then 'pending'
           when j.attempts >= 8 then 'failed'
           else 'pending'
         end,
         attempts = case when j.rerun_requested then 0 else j.attempts end,
         next_attempt_at = pg_catalog.now() + case
           when j.rerun_requested then interval '0 seconds'
           when j.attempts >= 8 then interval '0 seconds'
           else pg_catalog.make_interval(secs => least(3600, (5 * pg_catalog.power(2::numeric, greatest(0, least(j.attempts - 1, 10))))::integer))
         end,
         locked_until = null,
         lock_token = null,
         rerun_requested = false,
         last_error = case
           when j.rerun_requested then null
           else pg_catalog.left(pg_catalog.regexp_replace(coalesce(nullif(p_error_code, ''), 'UNKNOWN'), '[^A-Za-z0-9_.-]', '_', 'g'), 64)
         end,
         finished_at = case when j.rerun_requested or j.attempts < 8 then null else pg_catalog.now() end,
         updated_at = pg_catalog.now()
   where j.match_id = p_match_id
     and j.status = 'running'
     and j.lock_token = p_lock_token;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function private.p4_agent_reply_enqueue_resume_job()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_thread record;
begin
  if new.role <> 'owner' then
    return new;
  end if;

  select t.match_id, t.origin
    into v_thread
    from public.mvp_agent_thread t
   where t.id = new.thread_id;

  if v_thread.origin <> 'match' or v_thread.match_id is null then
    return new;
  end if;

  if exists (
    select 1
      from public.mvp_match m
     where m.id = v_thread.match_id
       and m.status = 'pending_dialogue'
       and m.close_reason = 'dialogue_waiting_owner'
  ) then
    perform private.p4_enqueue_resume_job(v_thread.match_id);
  end if;
  return new;
end;
$$;

drop trigger if exists mvp_agent_owner_reply_enqueue_resume on public.mvp_agent_thread_message;
create trigger mvp_agent_owner_reply_enqueue_resume
after insert on public.mvp_agent_thread_message
for each row execute function private.p4_agent_reply_enqueue_resume_job();

revoke all on function private.p4_enqueue_resume_job(uuid) from public, anon, authenticated, service_role;
revoke all on function private.p4_agent_reply_enqueue_resume_job() from public, anon, authenticated, service_role;
revoke all on function public.p4_enqueue_resume_job(uuid) from public, anon, authenticated;
revoke all on function public.p4_claim_resume_job(integer) from public, anon, authenticated;
revoke all on function public.p4_finish_resume_job(uuid, uuid) from public, anon, authenticated;
revoke all on function public.p4_retry_resume_job(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.p4_enqueue_resume_job(uuid) to service_role;
grant execute on function public.p4_claim_resume_job(integer) to service_role;
grant execute on function public.p4_finish_resume_job(uuid, uuid) to service_role;
grant execute on function public.p4_retry_resume_job(uuid, uuid, text) to service_role;

comment on table public.mvp_match_resume_job is
  'Durable outbox for resuming matches paused while waiting for an owner reply';

commit;
