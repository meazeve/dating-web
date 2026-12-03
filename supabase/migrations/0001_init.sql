-- =============================================================================
-- dating-web 数据层初始化迁移
-- 目标环境：Supabase (Postgres 15 + pgvector + RLS)
-- 约定：业务用户 id 为 text，与 Supabase Auth 的 auth.uid()::text 对齐
-- 全部语句可重复执行（create if not exists / DO 块守卫 / create unique index if not exists）
-- 不建视图、触发器、存储过程；软删除一律用 disabled boolean；全库 snake_case
-- =============================================================================

-- pgvector：profiles.traits vector(47)
create extension if not exists vector;

-- -----------------------------------------------------------------------------
-- 1. 用户账号与封禁状态
-- -----------------------------------------------------------------------------
create table if not exists public.users (
  id text primary key,
  created_time timestamptz default now(),
  name text not null,
  username text unique not null,
  avatar_url text,
  phone text unique,
  is_banned_from_posting boolean default false not null,
  ban_reason text,
  constraint users_ban_reason_check check (
    ban_reason is null or ban_reason in ('auto_rate_limit', 'under_review', 'confirmed_abuse')
  )
);

-- -----------------------------------------------------------------------------
-- 2. 用户画像与人格向量
-- -----------------------------------------------------------------------------
create table if not exists public.profiles (
  user_id text primary key references public.users (id),
  birth_date date,
  city text,
  height_cm int,
  education_level text,
  occupation text,
  relationship_status text[],
  wants_kids smallint,
  bio_text text,
  expect_text text,
  photo_urls text[],
  big5_openness smallint,
  big5_conscientiousness smallint,
  big5_extraversion smallint,
  big5_agreeableness smallint,
  big5_neuroticism smallint,
  traits vector(47),
  disabled boolean default false not null,
  created_time timestamptz,
  last_modification_time timestamptz,
  constraint big5_range_check check (
    coalesce(big5_openness, 50) between 0 and 100
    and coalesce(big5_conscientiousness, 50) between 0 and 100
    and coalesce(big5_extraversion, 50) between 0 and 100
    and coalesce(big5_agreeableness, 50) between 0 and 100
    and coalesce(big5_neuroticism, 50) between 0 and 100
  )
);

-- -----------------------------------------------------------------------------
-- 3. 检索硬条件偏好
-- -----------------------------------------------------------------------------
create table if not exists public.search_preferences (
  user_id text primary key references public.users (id),
  gender_ids text[],
  age_min int,
  age_max int,
  height_min_cm int,
  city text,
  max_distance_km int,
  two_way_gender boolean default true,
  two_way_age boolean default true,
  two_way_height boolean default false
);

-- -----------------------------------------------------------------------------
-- 4. 兼容性问题库
-- -----------------------------------------------------------------------------
create table if not exists public.compatibility_prompts (
  id bigserial primary key,
  question text not null,
  answer_type text not null default 'free_response'
    check (answer_type in ('free_response', 'multiple_choice', 'scale')),
  multiple_choice_options jsonb,
  category text,
  importance_score numeric default 0,
  answer_count bigint default 0
);

-- -----------------------------------------------------------------------------
-- 5. 用户对问题的回答
-- -----------------------------------------------------------------------------
create table if not exists public.compatibility_answers (
  id bigserial primary key,
  creator_id text references public.users (id),
  question_id bigint references public.compatibility_prompts (id),
  answer jsonb not null,
  importance smallint not null check (importance between -1 and 3),
  pref_choices int[],
  explanation text,
  created_time timestamptz default now(),
  unique (creator_id, question_id)
);

-- -----------------------------------------------------------------------------
-- 6. 两人匹配分快照（含双向意愿与门控）
-- -----------------------------------------------------------------------------
create table if not exists public.compatibility_scores (
  id bigserial primary key,
  user_a text not null,
  user_b text not null,
  score real,
  score_low real,
  score_high real,
  desire_a2b real,
  desire_b2a real,
  willing_a2b smallint,
  willing_b2a smallint,
  gate_status text check (gate_status in ('pass', 'fail_a', 'fail_b', 'both')),
  shared_answers int,
  reason jsonb,
  computed_at timestamptz default now()
);

-- 提示词里的 unique(least(...), greatest(...)) 属于表达式唯一约束，
-- Postgres 表约束只接受列名，因此用等价的命名唯一索引实现（可重复执行）。
create unique index if not exists compatibility_scores_pair_uniq
  on public.compatibility_scores (least(user_a, user_b), greatest(user_a, user_b));

-- -----------------------------------------------------------------------------
-- 7. 举报内容处置记录
-- -----------------------------------------------------------------------------
create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id text references public.users (id),
  content_type text not null check (
    content_type in ('profile', 'photo', 'message', 'ai_dialogue', 'offline_meet')
  ),
  content_id text,
  content_owner_id text,
  reason_code text not null check (
    reason_code in ('porn', 'fraud', 'minor', 'harassment', 'offline_danger', 'fake_profile', 'other')
  ),
  description text,
  status text not null default 'pending'
    check (status in ('pending', 'reviewing', 'upheld', 'dismissed')),
  handled_by text,
  handled_at timestamptz,
  created_time timestamptz default now()
);

-- -----------------------------------------------------------------------------
-- 8. 封禁历史（expires_at = null 表示永久）
-- -----------------------------------------------------------------------------
create table if not exists public.ban_records (
  id bigserial primary key,
  user_id text not null references public.users (id),
  scope text not null check (scope in ('posting', 'login', 'device', 'ip')),
  reason_code text,
  note text,
  starts_at timestamptz default now(),
  expires_at timestamptz,
  created_by text
);

comment on column public.ban_records.expires_at is 'NULL 表示永久封禁；不设额外布尔字段';

-- -----------------------------------------------------------------------------
-- 9. 双向屏蔽关系
-- -----------------------------------------------------------------------------
create table if not exists public.blocked_pairs (
  blocker_id text references public.users (id),
  blocked_id text references public.users (id),
  created_time timestamptz default now(),
  primary key (blocker_id, blocked_id)
);

-- -----------------------------------------------------------------------------
-- 10. 已拒绝用户名单
-- -----------------------------------------------------------------------------
create table if not exists public.rejection_log (
  user_id text references public.users (id),
  rejected_user_id text references public.users (id),
  reason text,
  created_time timestamptz default now(),
  primary key (user_id, rejected_user_id)
);

-- =============================================================================
-- RLS：10 张表全部启用
-- service_role 在 Supabase 中默认 BYPASSRLS，因此"仅 service_role 可读写"= 不建业务策略
-- =============================================================================
alter table public.users enable row level security;
alter table public.profiles enable row level security;
alter table public.search_preferences enable row level security;
alter table public.compatibility_prompts enable row level security;
alter table public.compatibility_answers enable row level security;
alter table public.compatibility_scores enable row level security;
alter table public.reports enable row level security;
alter table public.ban_records enable row level security;
alter table public.blocked_pairs enable row level security;
alter table public.rejection_log enable row level security;

-- 匿名角色不直接访问任何业务表（只读公开字段由 authenticated 承担）
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.users,
      public.profiles,
      public.search_preferences,
      public.compatibility_prompts,
      public.compatibility_answers,
      public.compatibility_scores,
      public.reports,
      public.ban_records,
      public.blocked_pairs,
      public.rejection_log
      from anon;
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- users：本人可读写自己一行；其他登录用户可读（公开列白名单见 supabase/README.md）
-- 说明：Postgres RLS 只能做行级控制；列级遮蔽按本任务边界不用 view/RPC，
--       客户端须只 select name / username / avatar_url 三列。
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'users' and policyname = 'users_select_self') then
    create policy users_select_self on public.users
      for select to authenticated
      using (id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'users' and policyname = 'users_select_others') then
    create policy users_select_others on public.users
      for select to authenticated
      using (true);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'users' and policyname = 'users_insert_self') then
    create policy users_insert_self on public.users
      for insert to authenticated
      with check (id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'users' and policyname = 'users_update_self') then
    create policy users_update_self on public.users
      for update to authenticated
      using (id = auth.uid()::text)
      with check (id = auth.uid()::text);
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- profiles：本人可读写；他人只读 disabled=false 且双向都未屏蔽的行
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'profiles' and policyname = 'profiles_select_self') then
    create policy profiles_select_self on public.profiles
      for select to authenticated
      using (user_id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'profiles' and policyname = 'profiles_select_others') then
    create policy profiles_select_others on public.profiles
      for select to authenticated
      using (
        disabled = false
        and not exists (
          select 1 from public.blocked_pairs bp
          where (bp.blocker_id = auth.uid()::text and bp.blocked_id = profiles.user_id)
             or (bp.blocker_id = profiles.user_id and bp.blocked_id = auth.uid()::text)
        )
      );
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'profiles' and policyname = 'profiles_insert_self') then
    create policy profiles_insert_self on public.profiles
      for insert to authenticated
      with check (user_id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'profiles' and policyname = 'profiles_update_self') then
    create policy profiles_update_self on public.profiles
      for update to authenticated
      using (user_id = auth.uid()::text)
      with check (user_id = auth.uid()::text);
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- search_preferences：仅本人可读写
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'search_preferences' and policyname = 'search_preferences_self_select') then
    create policy search_preferences_self_select on public.search_preferences
      for select to authenticated
      using (user_id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'search_preferences' and policyname = 'search_preferences_self_insert') then
    create policy search_preferences_self_insert on public.search_preferences
      for insert to authenticated
      with check (user_id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'search_preferences' and policyname = 'search_preferences_self_update') then
    create policy search_preferences_self_update on public.search_preferences
      for update to authenticated
      using (user_id = auth.uid()::text)
      with check (user_id = auth.uid()::text);
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- compatibility_prompts：题库所有人可读；写入仅 service_role（无策略即拒绝）
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'compatibility_prompts' and policyname = 'compatibility_prompts_select_all') then
    create policy compatibility_prompts_select_all on public.compatibility_prompts
      for select to authenticated
      using (true);
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- compatibility_answers：仅 creator 本人可读写
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'compatibility_answers' and policyname = 'compatibility_answers_select_self') then
    create policy compatibility_answers_select_self on public.compatibility_answers
      for select to authenticated
      using (creator_id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'compatibility_answers' and policyname = 'compatibility_answers_insert_self') then
    create policy compatibility_answers_insert_self on public.compatibility_answers
      for insert to authenticated
      with check (creator_id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'compatibility_answers' and policyname = 'compatibility_answers_update_self') then
    create policy compatibility_answers_update_self on public.compatibility_answers
      for update to authenticated
      using (creator_id = auth.uid()::text)
      with check (creator_id = auth.uid()::text);
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- compatibility_scores：仅 user_a / user_b 可读自己参与的记录；写入仅 service_role
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'compatibility_scores' and policyname = 'compatibility_scores_select_participant') then
    create policy compatibility_scores_select_participant on public.compatibility_scores
      for select to authenticated
      using (user_a = auth.uid()::text or user_b = auth.uid()::text);
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- reports：登录用户可 insert（reporter_id 必须等于 auth.uid()）；
--         select / update 仅 service_role（无策略即拒绝）
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'reports' and policyname = 'reports_insert_own') then
    create policy reports_insert_own on public.reports
      for insert to authenticated
      with check (reporter_id = auth.uid()::text);
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- ban_records / rejection_log：仅 service_role 可读写（无策略即拒绝）
-- -----------------------------------------------------------------------------

-- -----------------------------------------------------------------------------
-- blocked_pairs：本人可 insert；涉及本人可读（profiles 屏蔽判定依赖此策略）；
--                其余写操作仅 service_role
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'blocked_pairs' and policyname = 'blocked_pairs_insert_self') then
    create policy blocked_pairs_insert_self on public.blocked_pairs
      for insert to authenticated
      with check (blocker_id = auth.uid()::text);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public'
      and tablename = 'blocked_pairs' and policyname = 'blocked_pairs_select_involved') then
    create policy blocked_pairs_select_involved on public.blocked_pairs
      for select to authenticated
      using (blocker_id = auth.uid()::text or blocked_id = auth.uid()::text);
  end if;
end $$;

-- =============================================================================
-- 结束：0001_init.sql
-- =============================================================================
