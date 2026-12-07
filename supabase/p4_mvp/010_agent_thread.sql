-- P4 迁移：用户与本人分身的对话留档 + 配对缺资料时的回问
--
-- 产品口径（2026-12-07 确认）：
--   · 每次配对对话结束后，若分身缺本人资料（对方问起老家、过去经历等），
--     不改写对话、不编造，而是生成一条「分身提问」线程回问本人；
--   · 本人在「我的分身 → 对话记录」里回答；回答自动写入 mvp_agent_memory
--     （source='dialogue'），下一次配对即可使用；
--   · 资料收集（onboarding）对话不复制进本表，由 API 层以虚拟线程只读展示；
--   · 不拦截约会安排：提问只是提示。
--
-- 权限：只经 service_role 读写（API 投影），不做 authenticated 直读。
-- 幂等：create table/index if not exists；可重复执行。

begin;

create table if not exists public.mvp_agent_thread (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  match_id uuid references public.mvp_match(id) on delete set null,
  origin text not null default 'match' check (origin in ('match', 'manual')),
  title text not null check (char_length(title) between 1 and 120),
  status text not null default 'open' check (status in ('open', 'closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists mvp_agent_thread_user_idx
  on public.mvp_agent_thread (user_id, updated_at desc);

-- 同一用户同一匹配只保留一条提问线程（重复跑对话不重复打扰）。
create unique index if not exists mvp_agent_thread_match_once
  on public.mvp_agent_thread (user_id, match_id)
  where match_id is not null and origin = 'match';

create table if not exists public.mvp_agent_thread_message (
  id bigserial primary key,
  thread_id uuid not null references public.mvp_agent_thread(id) on delete cascade,
  role text not null check (role in ('owner', 'agent')),
  content text not null check (char_length(content) between 1 and 2000),
  meta jsonb,
  created_at timestamptz not null default now()
);

create index if not exists mvp_agent_thread_message_thread_idx
  on public.mvp_agent_thread_message (thread_id, id);

alter table public.mvp_agent_thread enable row level security;
alter table public.mvp_agent_thread_message enable row level security;

revoke all on public.mvp_agent_thread from public, anon, authenticated;
revoke all on public.mvp_agent_thread_message from public, anon, authenticated;

grant all on public.mvp_agent_thread to service_role;
grant all on public.mvp_agent_thread_message to service_role;
grant usage, select on sequence public.mvp_agent_thread_message_id_seq to service_role;

drop policy if exists mvp_agent_thread_service_all on public.mvp_agent_thread;
create policy mvp_agent_thread_service_all on public.mvp_agent_thread
  for all to service_role using (true) with check (true);

drop policy if exists mvp_agent_thread_message_service_all on public.mvp_agent_thread_message;
create policy mvp_agent_thread_message_service_all on public.mvp_agent_thread_message
  for all to service_role using (true) with check (true);

comment on table public.mvp_agent_thread is
  '用户与本人分身的对话线程：配对缺资料时的回问（origin=match），回答自动进入记忆';
comment on table public.mvp_agent_thread_message is
  '分身对话消息：role=agent 为分身提问，role=owner 为本人回答';

commit;
