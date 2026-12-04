-- P4 MVP 物理层：mvp_* 17 张表 + p1_profiles.profile_version + age_band 视图 + 投影函数 + RLS
-- 依据：docs/MVP_CONTRACT.md §3.1 / §5 / §7 / §10.3
-- 依赖（按 §3.2 顺序）：p1_standalone/001_profiles.sql -> p2_onboarding/001 + 002 -> p3_profile/001 -> 本文件
-- 规则：只新增/扩展，不改 p1-p3 已有表结构；全部语句可重复执行（if not exists / drop ... if exists / on conflict）。
-- 不得并入 migrations/0001_init.sql；不物理删除业务数据（由仓储层保证）。
begin;

-- ---------- 0. 前置检查 ----------
do $$
begin
  if to_regclass('auth.users') is null then
    raise exception '缺少 auth.users：必须在 Supabase 实例上执行';
  end if;
  if to_regclass('public.p1_profiles') is null then
    raise exception '缺少 public.p1_profiles：请先执行 p1_standalone/001_profiles.sql';
  end if;
  if to_regclass('public.app_config') is null then
    raise exception '缺少 public.app_config：请先执行 p2_onboarding/001_onboarding.sql';
  end if;
end $$;

-- ---------- 1. updated_at 触发器 ----------
create or replace function public.p4_touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- ---------- 2. p1_profiles 追加：乐观锁版本 + 派生年龄段 ----------
alter table public.p1_profiles add column if not exists profile_version int not null default 1;

alter table public.p1_profiles drop constraint if exists p1_profiles_profile_version_ok;
alter table public.p1_profiles
  add constraint p1_profiles_profile_version_ok check (profile_version >= 1);

create index if not exists p1_profiles_onboarding_idx
  on public.p1_profiles (onboarding_completed, profile_version);

-- 派生年龄段：只从 birth_date 计算，禁止把 birth_date 明文复制到其他表。
-- 金额/日期语义：与 backend/core/constants.cjs deriveAgeBand 保持一致（18-24 / 25-29 / ... / 60+）。
create or replace function public.p4_age_band(p_birth_date date, p_as_of date)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_birth_date is null or p_as_of is null then null
    when p_birth_date > p_as_of then null
    when (extract(year from age(p_as_of, p_birth_date)))::int < 18 then null
    when (extract(year from age(p_as_of, p_birth_date)))::int < 25 then '18-24'
    when (extract(year from age(p_as_of, p_birth_date)))::int >= 60 then '60+'
    else ((extract(year from age(p_as_of, p_birth_date)))::int / 5 * 5)::text || '-'
       || (((extract(year from age(p_as_of, p_birth_date)))::int / 5 * 5) + 4)::text
  end;
$$;

-- 本人可读的年龄段视图：security_invoker 让调用者受 p1_profiles 的 RLS 约束（authenticated 只能读自己）
create or replace view public.v_my_age_band
with (security_invoker = true) as
select p.user_id,
       public.p4_age_band(p.birth_date, current_date) as age_band
  from public.p1_profiles p
 where p.birth_date is not null;

revoke all on public.v_my_age_band from public, anon;
grant select on public.v_my_age_band to authenticated, service_role;

-- ---------- 3. mvp_app_user ----------
create table if not exists public.mvp_app_user (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text,
  role text not null default 'user' check (role in ('user', 'ops', 'admin')),
  status text not null default 'active'
    check (status in ('active', 'suspended', 'deletion_pending', 'deleted')),
  review_status text not null default 'not_required'
    check (review_status in ('not_required', 'pending', 'approved', 'rejected')),
  review_reason text check (review_reason is null or char_length(review_reason) <= 500),
  deletion_requested_at timestamptz,
  purge_after timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mvp_app_user_review_idx
  on public.mvp_app_user (review_status, created_at) where review_status = 'pending';
create index if not exists mvp_app_user_status_idx on public.mvp_app_user (status);

-- ---------- 4. mvp_consent ----------
create table if not exists public.mvp_consent (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in ('terms', 'privacy', 'ai_dialogue', 'photo_processing', 'marketing')),
  version text not null check (char_length(version) between 1 and 40),
  granted boolean not null,
  granted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  -- 未授予的记录（撤销）必须有撤销时间，避免"看起来有效的拒绝"
  constraint mvp_consent_revoked_shape check (granted or revoked_at is not null)
);
-- 同一 user+type 只有最新一条有效；历史保留
create unique index if not exists mvp_consent_one_valid
  on public.mvp_consent (user_id, type) where granted and revoked_at is null;
create index if not exists mvp_consent_user_idx on public.mvp_consent (user_id, type, created_at desc);

-- ---------- 5. mvp_matching_run ----------
create table if not exists public.mvp_matching_run (
  id uuid primary key default gen_random_uuid(),
  scope text not null default 'weekly' check (scope in ('weekly', 'manual', 'backfill')),
  status text not null default 'running' check (status in ('running', 'succeeded', 'failed')),
  requested_by uuid references auth.users(id) on delete set null,
  counts jsonb not null default '{}'::jsonb,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists mvp_matching_run_started_idx on public.mvp_matching_run (started_at desc);

-- ---------- 6. mvp_match ----------
create table if not exists public.mvp_match (
  id uuid primary key default gen_random_uuid(),
  run_id uuid references public.mvp_matching_run(id) on delete set null,
  user_a uuid not null references auth.users(id) on delete cascade,
  user_b uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending_dialogue' check (status in (
    'pending_dialogue', 'dialogue_running', 'awaiting_decision', 'mutual_yes',
    'declined', 'expired', 'cancelled', 'completed')),
  score numeric(6, 3) check (score is null or (score >= 0 and score <= 100)),
  reasons jsonb not null default '[]'::jsonb,
  criteria jsonb not null default '{}'::jsonb,
  close_reason text,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  decision_due_at timestamptz,
  closed_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint mvp_match_pair_order check (user_a < user_b),
  constraint mvp_match_distinct_users check (user_a <> user_b)
);
-- 无序对唯一（契约 §3.1 明确 least/greatest 写法）
create unique index if not exists mvp_match_pair_unique
  on public.mvp_match (least(user_a, user_b), greatest(user_a, user_b));
-- 同一无序用户对只能有一条非终态 match（契约 §4.2）
create unique index if not exists mvp_match_one_active_per_pair
  on public.mvp_match (least(user_a, user_b), greatest(user_a, user_b))
  where status in ('pending_dialogue', 'dialogue_running', 'awaiting_decision', 'mutual_yes');
create index if not exists mvp_match_user_a_idx on public.mvp_match (user_a, status, created_at desc);
create index if not exists mvp_match_user_b_idx on public.mvp_match (user_b, status, created_at desc);
create index if not exists mvp_match_run_idx on public.mvp_match (run_id);
create index if not exists mvp_match_published_idx
  on public.mvp_match (published_at desc) where published_at is not null;
create index if not exists mvp_match_due_idx
  on public.mvp_match (decision_due_at) where status = 'awaiting_decision';

-- ---------- 7. mvp_match_decision ----------
create table if not exists public.mvp_match_decision (
  match_id uuid not null references public.mvp_match(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  decision text not null default 'pending'
    check (decision in ('pending', 'accept', 'decline', 'expired')),
  reason text check (reason is null or char_length(reason) <= 500),
  decided_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (match_id, user_id),
  -- 非 pending 必须有表态时间
  constraint mvp_match_decision_decided_shape
    check (decision = 'pending' or decided_at is not null)
);
create index if not exists mvp_match_decision_user_idx
  on public.mvp_match_decision (user_id, decision, updated_at desc);

-- ---------- 8. mvp_dialogue_session / mvp_dialogue_message ----------
create table if not exists public.mvp_dialogue_session (
  id uuid primary key default gen_random_uuid(),
  match_id uuid not null unique references public.mvp_match(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'running', 'done', 'failed')),
  round_count int not null default 0 check (round_count between 0 and 20),
  plan jsonb not null default '{}'::jsonb,
  verdict jsonb,
  error text,
  started_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.mvp_dialogue_message (
  id bigserial primary key,
  session_id uuid not null references public.mvp_dialogue_session(id) on delete cascade,
  round int not null check (round between 1 and 20),
  speaker text not null check (speaker in ('a_agent', 'b_agent', 'moderator')),
  content text not null check (char_length(content) between 1 and 4000),
  created_at timestamptz not null default now()
);
create index if not exists mvp_dialogue_message_session_idx
  on public.mvp_dialogue_message (session_id, id);

-- ---------- 9. mvp_date / mvp_date_proposal / mvp_date_checkin ----------
create table if not exists public.mvp_date (
  id uuid primary key default gen_random_uuid(),
  match_id uuid not null references public.mvp_match(id) on delete cascade,
  status text not null default 'proposed' check (status in (
    'proposed', 'selected', 'confirmed', 'completed', 'no_show', 'cancelled', 'expired')),
  selected_proposal_id uuid,
  note text check (note is null or char_length(note) <= 2000),
  completion_note text check (completion_note is null or char_length(completion_note) <= 2000),
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  updated_at timestamptz not null default now()
);
-- 一个 match 同时最多一个未终态 date（可重新提案：历史 date 保留）
create unique index if not exists mvp_date_one_open_per_match
  on public.mvp_date (match_id)
  where status in ('proposed', 'selected', 'confirmed');
create index if not exists mvp_date_match_idx on public.mvp_date (match_id, created_at desc);
create index if not exists mvp_date_status_idx on public.mvp_date (status, created_at desc);

create table if not exists public.mvp_date_proposal (
  id uuid primary key default gen_random_uuid(),
  date_id uuid not null references public.mvp_date(id) on delete cascade,
  proposer_id uuid not null references auth.users(id) on delete cascade,
  start_at timestamptz not null,
  end_at timestamptz not null,
  timezone text not null default 'Asia/Shanghai' check (char_length(timezone) between 1 and 64),
  place_name text not null check (char_length(place_name) between 1 and 120),
  place_area text check (place_area is null or char_length(place_area) <= 120),
  place_note text check (place_note is null or char_length(place_note) <= 500),
  status text not null default 'proposed' check (status in ('proposed', 'selected', 'rejected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint mvp_date_proposal_time_order check (end_at > start_at),
  constraint mvp_date_proposal_duration check (end_at - start_at between interval '30 minutes' and interval '240 minutes')
);
create index if not exists mvp_date_proposal_date_idx
  on public.mvp_date_proposal (date_id, start_at);
-- 每个 date 最多一个 selected 方案
create unique index if not exists mvp_date_proposal_one_selected
  on public.mvp_date_proposal (date_id) where status = 'selected';

alter table public.mvp_date drop constraint if exists mvp_date_selected_proposal_fk;
alter table public.mvp_date
  add constraint mvp_date_selected_proposal_fk
  foreign key (selected_proposal_id) references public.mvp_date_proposal(id) on delete set null;

create table if not exists public.mvp_date_checkin (
  id uuid primary key default gen_random_uuid(),
  date_id uuid not null references public.mvp_date(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null check (status in ('safe', 'need_help', 'cancel')),
  note text check (note is null or char_length(note) <= 500),
  created_at timestamptz not null default now()
);
create index if not exists mvp_date_checkin_date_idx
  on public.mvp_date_checkin (date_id, created_at desc);
create index if not exists mvp_date_checkin_user_idx
  on public.mvp_date_checkin (user_id, created_at desc);

-- ---------- 10. mvp_feedback ----------
create table if not exists public.mvp_feedback (
  id uuid primary key default gen_random_uuid(),
  date_id uuid not null references public.mvp_date(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  met boolean not null default true,
  safety text check (safety in ('safe', 'unsafe')),
  would_meet_again text check (would_meet_again in ('yes', 'maybe', 'no')),
  rating int check (rating between 1 and 5),
  note text check (note is null or char_length(note) <= 2000),
  created_at timestamptz not null default now(),
  unique (date_id, user_id)
);
create index if not exists mvp_feedback_user_idx on public.mvp_feedback (user_id, created_at desc);

-- ---------- 11. mvp_report ----------
create table if not exists public.mvp_report (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references auth.users(id) on delete cascade,
  target_user_id uuid not null references auth.users(id) on delete cascade,
  match_id uuid references public.mvp_match(id) on delete set null,
  date_id uuid references public.mvp_date(id) on delete set null,
  reason text not null check (reason in (
    'harassment', 'fraud', 'impersonation', 'sexual_content', 'hate',
    'minor', 'spam', 'off_platform', 'no_show', 'other')),
  detail text check (detail is null or char_length(detail) <= 2000),
  evidence jsonb not null default '[]'::jsonb,  -- 只存消息 ID 等引用，不存原文
  status text not null default 'open' check (status in ('open', 'reviewing', 'actioned', 'dismissed')),
  resolution text,
  resolution_action text check (resolution_action in ('warn', 'suspend', 'ban', 'dismiss')),
  handled_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint mvp_report_not_self check (reporter_id <> target_user_id)
);
-- 同一 reporter+target 的 open 举报去重
create unique index if not exists mvp_report_one_open_per_pair
  on public.mvp_report (reporter_id, target_user_id) where status = 'open';
create index if not exists mvp_report_status_idx on public.mvp_report (status, created_at);
create index if not exists mvp_report_target_idx on public.mvp_report (target_user_id, created_at desc);

-- ---------- 12. mvp_block ----------
create table if not exists public.mvp_block (
  id uuid primary key default gen_random_uuid(),
  blocker_id uuid not null references auth.users(id) on delete cascade,
  blocked_id uuid not null references auth.users(id) on delete cascade,
  match_id uuid references public.mvp_match(id) on delete set null,
  reason text check (reason is null or char_length(reason) <= 500),
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  constraint mvp_block_not_self check (blocker_id <> blocked_id),
  unique (blocker_id, blocked_id)
);
-- 拉黑关系查询：双向判断要能走索引
create index if not exists mvp_block_blocked_idx on public.mvp_block (blocked_id, created_at desc);

-- ---------- 13. mvp_ban ----------
create table if not exists public.mvp_ban (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  scope text not null default 'all' check (scope in ('login', 'matching', 'all')),
  reason text not null check (char_length(reason) between 1 and 500),
  status text not null default 'active' check (status in ('active', 'expired', 'lifted')),
  starts_at timestamptz not null default now(),
  ends_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  lifted_at timestamptz,
  constraint mvp_ban_window check (ends_at is null or ends_at > starts_at)
);
-- 一个用户最多一条 active 封禁
create unique index if not exists mvp_ban_one_active
  on public.mvp_ban (user_id) where status = 'active';
create index if not exists mvp_ban_user_idx on public.mvp_ban (user_id, created_at desc);

-- ---------- 14. mvp_notification ----------
create table if not exists public.mvp_notification (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in (
    'match_new', 'decision_needed', 'mutual_yes', 'match_declined',
    'date_proposed', 'date_selected', 'date_confirmed', 'date_reminder',
    'date_completed', 'feedback_request', 'safety_checkin', 'moderation', 'system')),
  title text not null check (char_length(title) between 1 and 120),
  body text not null default '' check (char_length(body) <= 1000),
  payload jsonb not null default '{}'::jsonb,  -- 不得含敏感字段（birth_date/gender/聊天原文）
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists mvp_notification_user_idx
  on public.mvp_notification (user_id, created_at desc);
create index if not exists mvp_notification_unread_idx
  on public.mvp_notification (user_id) where read_at is null;

-- ---------- 15. mvp_idempotency ----------
create table if not exists public.mvp_idempotency (
  scope text not null check (char_length(scope) between 1 and 64),
  key text not null check (char_length(key) between 1 and 128),
  user_id uuid not null,
  method text,
  path text,
  request_hash text not null,
  response_json jsonb,
  status int,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (scope, key, user_id)
);
create index if not exists mvp_idempotency_expiry_idx on public.mvp_idempotency (expires_at);

-- ---------- 16. mvp_audit_log ----------
create table if not exists public.mvp_audit_log (
  id bigserial primary key,
  actor_id uuid references auth.users(id) on delete set null,
  action text not null check (char_length(action) between 1 and 80),
  target_type text,
  target_id text,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists mvp_audit_log_created_idx on public.mvp_audit_log (created_at desc);
create index if not exists mvp_audit_log_target_idx on public.mvp_audit_log (target_type, target_id);

-- actor_id 不加外键：删除 auth 用户时外键会触发 ON DELETE SET NULL，从而 UPDATE 审计行，
-- 与下面的 append-only 触发器冲突，导致账号删除 500。actor_id 保留 uuid 值即可追溯。
alter table public.mvp_audit_log drop constraint if exists mvp_audit_log_actor_id_fkey;

-- 审计日志只追加：禁止 update / delete（举报/封禁/删除/审核必须可追溯）
create or replace function public.p4_audit_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '审计日志只允许追加' using errcode = '42501';
end $$;

drop trigger if exists mvp_audit_log_append_only on public.mvp_audit_log;
create trigger mvp_audit_log_append_only
  before update or delete on public.mvp_audit_log
  for each row execute function public.p4_audit_append_only();

-- ---------- 17. updated_at 触发器（幂等 drop/create） ----------
do $$
declare
  t text;
begin
  foreach t in array array[
    'mvp_app_user', 'mvp_match', 'mvp_match_decision', 'mvp_dialogue_session',
    'mvp_date', 'mvp_date_proposal', 'mvp_report'
  ] loop
    execute format('drop trigger if exists %I on public.%I', t || '_touch', t);
    execute format(
      'create trigger %I before update on public.%I for each row execute function public.p4_touch_updated_at()',
      t || '_touch', t);
  end loop;
end $$;

-- ---------- 18. ensure_user：幂等建行 ----------
drop function if exists public.ensure_user(uuid, text, text);
create function public.ensure_user(p_user_id uuid, p_email text default null, p_role_hint text default null)
returns public.mvp_app_user
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.mvp_app_user;
  v_role text;
  v_caller uuid := auth.uid();
begin
  if p_user_id is null then
    raise exception '缺少 user_id' using errcode = '22023';
  end if;
  -- 本人只能初始化自己；service_role（auth.uid() 为空）可代建
  if v_caller is not null and v_caller <> p_user_id then
    raise exception '无权初始化其他用户' using errcode = '42501';
  end if;
  -- JWT/前端传入的 role 只作为首次建行提示，且只接受 service_role 传入
  v_role := case
    when v_caller is null and p_role_hint in ('user', 'ops', 'admin') then p_role_hint
    else 'user'
  end;

  insert into public.mvp_app_user (user_id, email, role)
  values (p_user_id, p_email, v_role)
  on conflict (user_id) do update
    set email = coalesce(excluded.email, public.mvp_app_user.email),
        updated_at = now()
  returning * into v_row;
  return v_row;
end $$;

-- ---------- 19. peer_projection：受控投影（唯一的跨用户资料出口） ----------
drop function if exists public.peer_projection(uuid, uuid, text);
create function public.peer_projection(p_viewer uuid, p_target uuid, p_stage text default 'match_card')
returns table (
  user_id uuid,
  display_name text,
  age_band text,
  city text,
  height_cm int,
  education_level text,
  occupation text,
  relationship_status text[],
  wants_kids text,
  bio_text text,
  expect_text text,
  tags text[]
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_match public.mvp_match;
  v_stage text := coalesce(nullif(p_stage, ''), 'match_card');
  v_extra boolean := false;
  v_decided boolean := false;
begin
  if p_viewer is null or p_target is null then
    raise exception '缺少 viewer/target' using errcode = '22023';
  end if;
  if v_stage not in ('match_card', 'after_mutual') then
    raise exception '不支持的投影阶段：%', v_stage using errcode = '22023';
  end if;
  -- 已登录调用者只能看自己的视角；service_role（auth.uid() 为空）可代算
  if auth.uid() is not null and auth.uid() <> p_viewer then
    raise exception '无权访问该投影' using errcode = '42501';
  end if;
  if not exists (select 1 from public.p1_profiles p where p.user_id = p_target) then
    raise exception '目标资料不存在' using errcode = 'P0002';
  end if;

  if p_viewer = p_target then
    v_extra := true;
  else
    select * into v_match
      from public.mvp_match m
     where m.user_a = least(p_viewer, p_target)
       and m.user_b = greatest(p_viewer, p_target)
       and m.published_at is not null
       and m.status in ('awaiting_decision', 'mutual_yes', 'completed')
     order by m.published_at desc
     limit 1;
    if v_match.id is null then
      raise exception '无可见匹配' using errcode = 'P0002';
    end if;
    -- 未表态前不给看：必须先完成本人 decision（或 match 已互相接受）
    select exists (
      select 1 from public.mvp_match_decision d
       where d.match_id = v_match.id and d.user_id = p_viewer and d.decision <> 'pending'
    ) into v_decided;
    if v_match.status = 'awaiting_decision' and not v_decided then
      raise exception '需先完成表态' using errcode = 'P0001';
    end if;
    v_extra := v_match.status in ('mutual_yes', 'completed');
  end if;

  if v_stage = 'after_mutual' and not v_extra then
    raise exception '尚未互相接受' using errcode = 'P0001';
  end if;

  return query
    select p.user_id,
           p.display_name,
           public.p4_age_band(p.birth_date, current_date) as age_band,
           p.city,
           case when v_stage = 'after_mutual' and v_extra then p.height_cm end,
           case when v_stage = 'after_mutual' and v_extra then p.education_level end,
           case when v_stage = 'after_mutual' and v_extra then p.occupation end,
           case when v_stage = 'after_mutual' and v_extra then p.relationship_status end,
           case when v_stage = 'after_mutual' and v_extra then p.wants_kids end,
           -- p3 只建了 intro/expect 两列；契约字段 bio_text/expect_text 映射到这两列（见 README 缺口）
           case when v_stage = 'after_mutual' and v_extra then p.intro end,
           case when v_stage = 'after_mutual' and v_extra then p.expect end,
           case when v_stage = 'after_mutual' and v_extra then p.tags end
      from public.p1_profiles p
     where p.user_id = p_target;
end $$;

-- ---------- 19a. 契约命名别名 ----------
-- 契约 §3.1/任务书使用 ensure_app_user(uuid,email) 与 get_peer_projection(viewer,target,stage)；
-- 这两个 wrapper 只是转发到上面的实现，保持单一实现来源，便于调用方按契约命名。
create or replace function public.ensure_app_user(p_user_id uuid, p_email text)
returns public.mvp_app_user
language sql
security definer
set search_path = ''
as $$
  select public.ensure_user(p_user_id, p_email, null);
$$;

create or replace function public.get_peer_projection(
  p_viewer uuid,
  p_target uuid,
  p_stage text default 'match_card'
)
returns table (
  user_id uuid,
  display_name text,
  age_band text,
  city text,
  height_cm int,
  education_level text,
  occupation text,
  relationship_status text[],
  wants_kids text,
  bio_text text,
  expect_text text,
  tags text[]
)
language sql
security definer
set search_path = ''
as $$
  select * from public.peer_projection(p_viewer, p_target, coalesce(nullif(p_stage, ''), 'match_card'));
$$;

-- ---------- 19b. p2 RPC 的 service 侧包装 ----------
-- p2_start_onboarding / p2_confirm_onboarding 内部依赖 auth.uid()，而仓储层
-- 只用 service_role key 调 PostgREST（auth.uid() 为空）。这里加显式 user_id
-- 的包装：service_role 可代指定用户；已登录用户只能操作自己（防伪造）。
create or replace function public.p4_start_onboarding(
  p_user_id uuid,
  p_force_new boolean default false
) returns public.onboarding_session
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    raise exception '缺少 user_id' using errcode = '22023';
  end if;
  if auth.uid() is not null and auth.uid() <> p_user_id then
    raise exception '无权操作他人会话' using errcode = '42501';
  end if;
  return private.p2_onboarding_start(p_user_id, coalesce(p_force_new, false));
end $$;

create or replace function public.p4_confirm_onboarding(
  p_session_id uuid,
  p_user_id uuid,
  p_confirm_idempotency_key uuid,
  p_draft_version int,
  p_fields jsonb,
  p_open_questions jsonb default '[]'::jsonb,
  p_terms_version text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    raise exception '缺少 user_id' using errcode = '22023';
  end if;
  if auth.uid() is not null and auth.uid() <> p_user_id then
    raise exception '无权操作他人会话' using errcode = '42501';
  end if;
  return private.p2_onboarding_confirm(
    p_session_id, p_user_id, p_confirm_idempotency_key,
    p_draft_version, p_fields, p_open_questions, p_terms_version);
end $$;

-- ---------- 20. 权限：默认拒绝，service_role 全权 ----------
do $$
declare
  t text;
begin
  foreach t in array array[
    'mvp_app_user', 'mvp_consent', 'mvp_matching_run', 'mvp_match', 'mvp_match_decision',
    'mvp_dialogue_session', 'mvp_dialogue_message', 'mvp_date', 'mvp_date_proposal',
    'mvp_date_checkin', 'mvp_feedback', 'mvp_report', 'mvp_block', 'mvp_ban',
    'mvp_notification', 'mvp_idempotency', 'mvp_audit_log'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
    -- service_role 显式策略（虽然 service_role 具备 bypassrls，仍显式声明，便于审计）
    execute format('drop policy if exists %I on public.%I', t || '_service_all', t);
    execute format(
      'create policy %I on public.%I for all to service_role using (true) with check (true)',
      t || '_service_all', t);
  end loop;
end $$;

grant usage, select on sequence public.mvp_dialogue_message_id_seq to service_role;
grant usage, select on sequence public.mvp_audit_log_id_seq to service_role;

-- authenticated 的最小读取面（默认拒绝；以下逐条放开，且都带本人/参与者条件）
grant select on public.mvp_app_user to authenticated;
grant select, insert on public.mvp_consent to authenticated;
grant select on public.mvp_match to authenticated;
grant select on public.mvp_match_decision to authenticated;
grant select on public.mvp_date to authenticated;
grant select on public.mvp_date_proposal to authenticated;
grant select on public.mvp_date_checkin to authenticated;
grant select, insert on public.mvp_feedback to authenticated;
grant select on public.mvp_block to authenticated;
grant select, update on public.mvp_notification to authenticated;
-- 对话：匹配双方只读（策略再限制为已发布 match 的参与者）；写入只经 service_role
grant select on public.mvp_dialogue_session to authenticated;
grant select on public.mvp_dialogue_message to authenticated;
-- 举报(mvp_report)、封禁(mvp_ban)、匹配运行、幂等、审计：只经 service_role
revoke all on public.mvp_report, public.mvp_ban, public.mvp_matching_run,
  public.mvp_idempotency, public.mvp_audit_log from public, anon, authenticated;

-- ---------- 21. RLS 策略 ----------
drop policy if exists mvp_app_user_select_own on public.mvp_app_user;
create policy mvp_app_user_select_own on public.mvp_app_user
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists mvp_consent_select_own on public.mvp_consent;
create policy mvp_consent_select_own on public.mvp_consent
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists mvp_consent_insert_own on public.mvp_consent;
create policy mvp_consent_insert_own on public.mvp_consent
  for insert to authenticated with check ((select auth.uid()) = user_id);

-- match：只给参与者，且只给已发布（published_at not null）
drop policy if exists mvp_match_select_participant on public.mvp_match;
create policy mvp_match_select_participant on public.mvp_match
  for select to authenticated
  using (
    published_at is not null
    and (select auth.uid()) in (user_a, user_b)
  );

-- decision：只看自己的表态，绝不暴露对方 decision
drop policy if exists mvp_match_decision_select_own on public.mvp_match_decision;
create policy mvp_match_decision_select_own on public.mvp_match_decision
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists mvp_date_select_participant on public.mvp_date;
create policy mvp_date_select_participant on public.mvp_date
  for select to authenticated
  using (exists (
    select 1 from public.mvp_match m
     where m.id = mvp_date.match_id
       and m.published_at is not null
       and (select auth.uid()) in (m.user_a, m.user_b)
  ));

drop policy if exists mvp_date_proposal_select_participant on public.mvp_date_proposal;
create policy mvp_date_proposal_select_participant on public.mvp_date_proposal
  for select to authenticated
  using (exists (
    select 1
      from public.mvp_date d
      join public.mvp_match m on m.id = d.match_id
     where d.id = mvp_date_proposal.date_id
       and m.published_at is not null
       and (select auth.uid()) in (m.user_a, m.user_b)
  ));

drop policy if exists mvp_date_checkin_select_own on public.mvp_date_checkin;
create policy mvp_date_checkin_select_own on public.mvp_date_checkin
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists mvp_feedback_select_own on public.mvp_feedback;
create policy mvp_feedback_select_own on public.mvp_feedback
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists mvp_feedback_insert_own on public.mvp_feedback;
create policy mvp_feedback_insert_own on public.mvp_feedback
  for insert to authenticated with check ((select auth.uid()) = user_id);

drop policy if exists mvp_block_select_own on public.mvp_block;
create policy mvp_block_select_own on public.mvp_block
  for select to authenticated using ((select auth.uid()) = blocker_id);

drop policy if exists mvp_notification_select_own on public.mvp_notification;
create policy mvp_notification_select_own on public.mvp_notification
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists mvp_notification_update_own on public.mvp_notification;
create policy mvp_notification_update_own on public.mvp_notification
  for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- 对话会话/消息：只给已发布 match 的双方读；不做跨用户暴露
drop policy if exists mvp_dialogue_session_select_participant on public.mvp_dialogue_session;
create policy mvp_dialogue_session_select_participant on public.mvp_dialogue_session
  for select to authenticated
  using (exists (
    select 1 from public.mvp_match m
     where m.id = mvp_dialogue_session.match_id
       and m.published_at is not null
       and (select auth.uid()) in (m.user_a, m.user_b)
  ));

drop policy if exists mvp_dialogue_message_select_participant on public.mvp_dialogue_message;
create policy mvp_dialogue_message_select_participant on public.mvp_dialogue_message
  for select to authenticated
  using (exists (
    select 1
      from public.mvp_dialogue_session s
      join public.mvp_match m on m.id = s.match_id
     where s.id = mvp_dialogue_message.session_id
       and m.published_at is not null
       and (select auth.uid()) in (m.user_a, m.user_b)
  ));

-- ---------- 22. 函数权限 ----------
revoke all on function public.ensure_user(uuid, text, text) from public, anon;
grant execute on function public.ensure_user(uuid, text, text) to authenticated, service_role;

revoke all on function public.peer_projection(uuid, uuid, text) from public, anon;
grant execute on function public.peer_projection(uuid, uuid, text) to authenticated, service_role;

revoke all on function public.ensure_app_user(uuid, text) from public, anon;
grant execute on function public.ensure_app_user(uuid, text) to authenticated, service_role;

revoke all on function public.get_peer_projection(uuid, uuid, text) from public, anon;
grant execute on function public.get_peer_projection(uuid, uuid, text) to authenticated, service_role;

revoke all on function public.p4_start_onboarding(uuid, boolean) from public, anon;
grant execute on function public.p4_start_onboarding(uuid, boolean) to authenticated, service_role;

revoke all on function public.p4_confirm_onboarding(uuid, uuid, uuid, int, jsonb, jsonb, text) from public, anon;
grant execute on function public.p4_confirm_onboarding(uuid, uuid, uuid, int, jsonb, jsonb, text) to authenticated, service_role;

revoke all on function public.p4_age_band(date, date) from public, anon;
grant execute on function public.p4_age_band(date, date) to authenticated, service_role;

commit;
