-- ============================================================================
-- 002_agent_profile.sql
-- 「我的分身」第一期：近期记忆 / 指令 / 知识库
--
--   mvp_agent_memory       用户可见的近期记忆（archived_at 非空即远期归档，用户不可见）
--   mvp_agent_instruction  用户写给分身的行为指令（每个用户一条）
--   mvp_agent_knowledge    知识库条目（txt/md 已解析出摘要；图片/文档先接收）
--
-- 只经 service_role 读写；不做 authenticated 直读，避免绕过 API 投影。
-- 可重复执行（幂等）。
-- ============================================================================

-- ---------- 1. mvp_agent_memory ----------
create table if not exists public.mvp_agent_memory (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  text text not null check (char_length(text) between 1 and 500),
  source text not null default 'user' check (source in ('user', 'dialogue', 'onboarding')),
  archived_at timestamptz,
  archived_summary text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mvp_agent_memory_active_idx
  on public.mvp_agent_memory (user_id, created_at desc) where archived_at is null;

-- ---------- 2. mvp_agent_instruction ----------
create table if not exists public.mvp_agent_instruction (
  user_id uuid primary key references auth.users(id) on delete cascade,
  text text not null default '' check (char_length(text) <= 2000),
  updated_at timestamptz not null default now()
);

-- ---------- 3. mvp_agent_knowledge ----------
create table if not exists public.mvp_agent_knowledge (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  kind text not null check (kind in ('text', 'image', 'document')),
  status text not null default 'received' check (status in ('parsed', 'received', 'pending_parse')),
  excerpt text check (excerpt is null or char_length(excerpt) <= 1200),
  size_bytes int check (size_bytes is null or size_bytes between 0 and 10485760),
  created_at timestamptz not null default now()
);
create index if not exists mvp_agent_knowledge_user_idx
  on public.mvp_agent_knowledge (user_id, created_at desc);

-- ---------- 4. 权限：只走 service_role ----------
do $$
declare
  t text;
begin
  foreach t in array array[
    'mvp_agent_memory', 'mvp_agent_instruction', 'mvp_agent_knowledge'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
    execute format('drop policy if exists %I on public.%I', t || '_service_all', t);
    execute format(
      'create policy %I on public.%I for all to service_role using (true) with check (true)',
      t || '_service_all', t);
  end loop;
end $$;
