-- P3 运维后台 + 客服后台 数据层（草稿 v0.1，2026-12-04）
-- 状态：仅静态检查；未在任何 Supabase 实例执行。禁止直接用于已有数据的实例。
-- 依赖：auth.users（Supabase GoTrue）。可选依赖 public.p1_profiles（仅客服快照函数动态读取，缺表不影响建表）。
-- 独立脚本：不并入 supabase/migrations/0001_init.sql（该文件不可部署），不修改 p1_standalone/ 与 p2_onboarding/。
-- 幂等：全部 create table/index if not exists、create or replace function、drop trigger/policy if exists，可重复执行。
-- 核心设计：后台表对 anon / authenticated 零表级授权，RLS 开启且不建任何 permissive 策略；
--           唯一读写入口是 public.p3_* RPC（security definer + 内部角色校验 + 同事务写审计）。
--           理由：PostgREST 的 SELECT 无法审计，而需求要求「查看用户资料」必须留痕。
begin;

-- ---------- 0. 前置检查 ----------
do $$
begin
  if to_regclass('auth.users') is null then
    raise exception '缺少 auth.users：必须在 Supabase 实例上执行';
  end if;
end $$;

create extension if not exists pgcrypto with schema extensions;
create schema if not exists private;

-- ---------- 1. 角色表（软撤销，不可物理删除） ----------
-- 谁能读：仅 p3_list_roles()（ops / super_admin），客服无入口；service_role 可 SELECT。
-- 谁能写：仅 p3_grant_role() / p3_revoke_role()（super_admin，且禁止操作自己）。
create table if not exists public.admin_roles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,                       -- 故意不建 auth.users 外键：账号删除不得抹掉授权事实
  role text not null check (role in ('ops', 'support', 'super_admin')),
  granted_by uuid,
  grant_reason text not null check (char_length(grant_reason) between 1 and 500),
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid,
  revoke_reason text,
  constraint admin_roles_grant_reason_on_revoke check (revoked_at is null or revoke_reason is not null),
  constraint admin_roles_self_grant check (granted_by is null or granted_by <> user_id)
);
create unique index if not exists admin_roles_one_active_per_user_role
  on public.admin_roles (user_id, role) where revoked_at is null;
create index if not exists admin_roles_user on public.admin_roles (user_id);

-- ---------- 2. 审计日志（append-only） ----------
-- 谁能读：仅 p3_audit_query()（super_admin）；service_role 可 SELECT。
-- 谁能写：只有 security definer 的 RPC 内部可 INSERT；不授予任何角色 INSERT/UPDATE/DELETE。
create table if not exists public.admin_audit_log (
  id bigserial primary key,
  actor_id uuid,                                -- 故意无外键：账号删除后审计仍完整
  actor_role text not null check (actor_role in (
    'user', 'support', 'ops', 'super_admin', 'system', 'service_role', 'anonymous')),
  actor_type text not null check (actor_type in ('user', 'service_role', 'system', 'anonymous')),
  action text not null check (action in (
    -- 业务变更：由 RPC 在同一事务内写
    'role_grant', 'role_revoke', 'user_ban', 'user_unban', 'profile_view', 'data_export',
    'model_config_change', 'ticket_create', 'ticket_reply', 'ticket_status_change',
    'provider_registry_change',
    -- 服务端事件：没有数据库会话的失败路径（登录失败、鉴权拒绝等），经 p3_audit_event 追加
    'login_success', 'login_failed', 'login_denied', 'logout', 'authz_denied',
    'ops_user_list', 'ops_user_detail', 'ticket_transition_rejected')),
  target_type text not null check (target_type in (
    'user', 'role', 'ban', 'ticket', 'model_config', 'llm_usage', 'export', 'app', 'endpoint',
    'provider_registry')),
  target_id text check (target_id is null or char_length(target_id) <= 200),
  phase text not null default 'result' check (phase in ('intent', 'result')),
  before_state jsonb,
  after_state jsonb,
  detail jsonb check (detail is null or jsonb_typeof(detail) = 'object'),
  reason text check (reason is null or char_length(reason) <= 500),
  request_ip text check (request_ip is null or char_length(request_ip) <= 100),
  user_agent text check (user_agent is null or char_length(user_agent) <= 500),
  created_at timestamptz not null default now()
);
create index if not exists admin_audit_log_created on public.admin_audit_log (created_at desc);
create index if not exists admin_audit_log_actor on public.admin_audit_log (actor_id, created_at desc);
create index if not exists admin_audit_log_target on public.admin_audit_log (target_type, target_id);

-- ---------- 3. 封禁表（软撤销 = 解封） ----------
-- 谁能读：仅 p3_list_bans()（ops / super_admin）。
-- 谁能写：仅 p3_ban_user() / p3_unban_user()（ops / super_admin，禁止封禁自己）。
create table if not exists public.admin_user_bans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,                        -- 故意无外键，同 admin_roles
  reason text not null check (char_length(reason) between 1 and 500),
  banned_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz,                       -- null = 永久；到期即失效，由应用层判断
  revoked_at timestamptz,
  revoked_by uuid,
  revoke_reason text,
  constraint admin_user_bans_self check (banned_by <> user_id),
  constraint admin_user_bans_revoke_reason check (revoked_at is null or revoke_reason is not null)
);
create unique index if not exists admin_user_bans_one_active_per_user
  on public.admin_user_bans (user_id) where revoked_at is null;
create index if not exists admin_user_bans_user on public.admin_user_bans (user_id);

-- ---------- 4. 客服工单 ----------
-- 谁能读：本人经 p3_my_tickets()；客服经 p3_support_list_tickets() / p3_support_ticket_detail()。
-- 谁能写：本人经 p3_create_ticket() / p3_reply_ticket()；客服经 p3_support_reply()。
create table if not exists public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  subject text not null check (char_length(subject) between 1 and 200),
  category text not null check (category in ('account', 'profile', 'matching', 'report', 'billing', 'other')),
  status text not null default 'open' check (status in ('open', 'in_progress', 'waiting_user', 'resolved', 'closed')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  assigned_to uuid,
  assigned_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz,
  closed_at timestamptz,
  closed_reason text check (closed_reason is null or char_length(closed_reason) <= 500),
  constraint support_tickets_assign_pair check ((assigned_to is null) = (assigned_at is null))
);
create index if not exists support_tickets_user on public.support_tickets (user_id, created_at desc);
create index if not exists support_tickets_queue on public.support_tickets (status, priority, created_at desc);
create index if not exists support_tickets_assignee on public.support_tickets (assigned_to, status);

-- ---------- 5. 工单消息 ----------
create table if not exists public.support_ticket_messages (
  id bigserial primary key,
  ticket_id uuid not null references public.support_tickets(id) on delete cascade,
  sender_id uuid not null,
  sender_role text not null check (sender_role in ('user', 'support', 'system')),
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);
create index if not exists support_ticket_messages_ticket on public.support_ticket_messages (ticket_id, id);

-- ---------- 6. 模型配置（运维可改，客服不可见） ----------
-- 谁能读：仅 p3_get_model_config()（ops / super_admin）。
-- 谁能写：仅 p3_set_model_config()（ops / super_admin），同事务写 model_config_change 审计。
-- 严禁在本表存放任何 provider 密钥；密钥只走服务端环境变量。
create table if not exists public.llm_model_config (
  id uuid primary key default gen_random_uuid(),
  purpose text not null check (char_length(purpose) between 1 and 60),
  provider text not null check (char_length(provider) between 1 and 60),
  model text not null check (char_length(model) between 1 and 120),
  params jsonb not null default '{}'::jsonb check (jsonb_typeof(params) = 'object'),
  is_active boolean not null default true,
  budget_cny numeric(12, 4) check (budget_cny is null or budget_cny >= 0),  -- 记录用，本轮不强制封顶
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint llm_model_config_unique unique (purpose, provider, model)
);

-- ---------- 7. LLM 用量（账单归因唯一依据，append-only） ----------
-- 谁能读：仅 p3_llm_usage_summary() / p3_export_llm_usage()（ops / super_admin）。
-- 谁能写：仅 p3_record_llm_usage()（service_role，且函数内再校验一次 JWT role）。
create table if not exists public.llm_usage (
  id bigserial primary key,
  request_id uuid,                              -- 可空：llm 层的 entry.requestId 允许 null
  user_id uuid,                                -- 故意无外键：账号删除不得抹掉账单归因
  purpose text not null check (char_length(purpose) between 1 and 60),
  provider text not null check (char_length(provider) between 1 and 60),
  model text not null check (char_length(model) between 1 and 120),
  endpoint text not null check (endpoint in ('chat/completions', 'responses', 'embeddings')),
  prompt_tokens int not null check (prompt_tokens >= 0),
  completion_tokens int not null check (completion_tokens >= 0),
  total_tokens int not null check (total_tokens >= 0),
  -- cost_cny 可空是语义要求，不是"暂时没数据"：失败调用拿不到 usage（上游是否已计费不可知），
  -- 未在 models.cjs 登记价格的模型也无法估算。记 null 而不是 0，避免把不可归因的调用伪装成免费。
  -- 精度必须是 numeric(18, 10)：llm 层 estimateCostCny 用 toFixed(8) 产出 8 位小数。
  -- 曾经的 numeric(12, 6) 会把 1 token 的便宜模型调用（如 0.0000001）四舍五入成 0.000000，
  -- 而它仍然不是 null → (cost_cny is not null) = priced 照样通过、不报错，账面却变成"免费"，
  -- 等于用存储精度偷偷违反"不许记 0 冒充免费"。10 位小数为 8 位留足余量。
  -- 注意：这里**故意不加** cost_cny > 0 —— 登记价格为 0 的模型（真免费）会合法地写 0。
  cost_cny numeric(18, 10) check (cost_cny is null or cost_cny >= 0),
  priced boolean not null default false,
  status text not null check (status in ('ok', 'error')),
  error_kind text check (error_kind is null or error_kind in (
    'config', 'unknown_model', 'budget_exceeded', 'timeout', 'rate_limited',
    'client_error', 'server_error', 'network', 'invalid_response')),
  latency_ms int check (latency_ms is null or latency_ms >= 0),
  attempts int not null default 1 check (attempts >= 1),
  created_at timestamptz not null default now(),
  constraint llm_usage_request_unique unique (request_id),
  constraint llm_usage_token_sum check (total_tokens = prompt_tokens + completion_tokens),
  constraint llm_usage_error_matches_status check ((status = 'ok') = (error_kind is null)),
  -- llm 层的 entry.priced 由 costCny !== null 推出，因此这两列必须一致
  constraint llm_usage_priced_matches_cost check ((cost_cny is not null) = priced)
);
create index if not exists llm_usage_created on public.llm_usage (created_at desc);
create index if not exists llm_usage_user on public.llm_usage (user_id, created_at desc);
create index if not exists llm_usage_purpose on public.llm_usage (purpose, model, created_at desc);

-- ---------- 8. 守卫触发器 ----------
-- append-only：审计与用量连 owner / service_role 都不允许改删
create or replace function private.p3_append_only() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '表 % 为 append-only，禁止 % 操作', tg_table_name, tg_op using errcode = '42501';
end;
$$;

create or replace function private.p3_admin_roles_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception '角色授予记录不可物理删除，只能撤销' using errcode = '42501';
  end if;
  if new.id is distinct from old.id
     or new.user_id is distinct from old.user_id
     or new.role is distinct from old.role
     or new.granted_by is distinct from old.granted_by
     or new.granted_at is distinct from old.granted_at
     or new.grant_reason is distinct from old.grant_reason then
    raise exception '角色记录除撤销字段外不可修改' using errcode = '42501';
  end if;
  if old.revoked_at is not null then
    raise exception '已撤销的角色记录不可再变更' using errcode = '42501';
  end if;
  if new.revoked_at is null or new.revoked_by is null or new.revoke_reason is null then
    raise exception '角色记录只允许写入完整撤销信息（revoked_at/revoked_by/revoke_reason）' using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function private.p3_ban_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception '封禁记录不可物理删除，只能解封' using errcode = '42501';
  end if;
  if new.id is distinct from old.id
     or new.user_id is distinct from old.user_id
     or new.reason is distinct from old.reason
     or new.banned_by is distinct from old.banned_by
     or new.created_at is distinct from old.created_at
     or new.expires_at is distinct from old.expires_at then
    raise exception '封禁记录除解封字段外不可修改' using errcode = '42501';
  end if;
  if old.revoked_at is not null then
    raise exception '已解封的记录不可再变更' using errcode = '42501';
  end if;
  if new.revoked_at is null or new.revoked_by is null or new.revoke_reason is null then
    raise exception '封禁记录只允许写入完整解封信息' using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function private.p3_model_config_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception '模型配置不可删除，请把 is_active 置为 false' using errcode = '42501';
  end if;
  if new.id is distinct from old.id or new.created_at is distinct from old.created_at then
    raise exception '模型配置的 id / created_at 不可修改' using errcode = '42501';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

-- 工单状态机：合法迁移只有下面 5 组，其余（含 closed 的任何出口）一律拒绝
create or replace function private.p3_ticket_guard() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_allowed text[];
begin
  if new.id is distinct from old.id
     or new.user_id is distinct from old.user_id
     or new.created_at is distinct from old.created_at then
    raise exception '工单归属与创建时间不可修改' using errcode = '42501';
  end if;
  if new.status is distinct from old.status then
    v_allowed := case old.status
      when 'open'         then array['in_progress', 'resolved', 'closed']
      when 'in_progress'  then array['waiting_user', 'resolved', 'closed']
      when 'waiting_user' then array['in_progress', 'resolved', 'closed']
      when 'resolved'     then array['in_progress', 'closed']
      else array[]::text[]
    end;
    if not (new.status = any (v_allowed)) then
      raise exception '非法工单状态迁移：% -> %', old.status, new.status using errcode = '22023';
    end if;
    if new.status = 'resolved' then
      new.resolved_at := now();
    end if;
    if new.status = 'closed' then
      new.closed_at := now();
    end if;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists p3_admin_audit_log_append_only on public.admin_audit_log;
create trigger p3_admin_audit_log_append_only
  before update or delete on public.admin_audit_log
  for each row execute function private.p3_append_only();

drop trigger if exists p3_llm_usage_append_only on public.llm_usage;
create trigger p3_llm_usage_append_only
  before update or delete on public.llm_usage
  for each row execute function private.p3_append_only();

drop trigger if exists p3_support_ticket_messages_no_update on public.support_ticket_messages;
create trigger p3_support_ticket_messages_no_update
  before update on public.support_ticket_messages
  for each row execute function private.p3_append_only();

drop trigger if exists p3_admin_roles_guard on public.admin_roles;
create trigger p3_admin_roles_guard
  before update or delete on public.admin_roles
  for each row execute function private.p3_admin_roles_guard();

drop trigger if exists p3_admin_user_bans_guard on public.admin_user_bans;
create trigger p3_admin_user_bans_guard
  before update or delete on public.admin_user_bans
  for each row execute function private.p3_ban_guard();

drop trigger if exists p3_llm_model_config_guard on public.llm_model_config;
create trigger p3_llm_model_config_guard
  before update or delete on public.llm_model_config
  for each row execute function private.p3_model_config_guard();

drop trigger if exists p3_support_tickets_guard on public.support_tickets;
create trigger p3_support_tickets_guard
  before update on public.support_tickets
  for each row execute function private.p3_ticket_guard();

-- ---------- 9. 私有辅助函数 ----------
-- 角色校验：实时查表，撤销（revoked_at）后立即失效
create or replace function private.p3_require_role(p_roles text[])
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception '未登录' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.admin_roles r
     where r.user_id = v_uid and r.revoked_at is null and r.role = any (p_roles)
  ) then
    raise exception '缺少角色：%', array_to_string(p_roles, '/') using errcode = '42501';
  end if;
  return v_uid;
end;
$$;

create or replace function private.p3_actor_role(p_uid uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text;
begin
  if p_uid is null then
    return 'system';
  end if;
  select r.role into v_role
    from public.admin_roles r
   where r.user_id = p_uid and r.revoked_at is null
   order by case r.role when 'super_admin' then 1 when 'ops' then 2 when 'support' then 3 else 4 end
   limit 1;
  return coalesce(v_role, 'user');
end;
$$;

create or replace function private.p3_audit(
  p_actor_id uuid,
  p_actor_role text,
  p_action text,
  p_target_type text,
  p_target_id text,
  p_before jsonb default null,
  p_after jsonb default null,
  p_reason text default null,
  p_detail jsonb default null,
  p_phase text default 'result'
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_headers jsonb;
  v_ip text;
  v_ua text;
begin
  begin
    v_headers := current_setting('request.headers', true)::jsonb;
  exception when others then
    v_headers := null;
  end;
  if v_headers is not null then
    v_ip := left(coalesce(v_headers ->> 'x-forwarded-for', v_headers ->> 'cf-connecting-ip'), 100);
    v_ua := left(v_headers ->> 'user-agent', 500);
  end if;
  insert into public.admin_audit_log
    (actor_id, actor_role, actor_type, action, target_type, target_id, phase,
     before_state, after_state, detail, reason, request_ip, user_agent)
  values
    (p_actor_id, coalesce(p_actor_role, 'anonymous'),
     case when p_actor_id is null then 'system' else 'user' end,
     p_action, p_target_type, p_target_id, coalesce(p_phase, 'result'),
     p_before, p_after, p_detail, p_reason, v_ip, v_ua);
end;
$$;

-- 邮箱脱敏：保留 local part 前 2 字符 + 完整域名，形如 ab***@outlook.com。
-- 放 private schema：不是对外契约，不给任何角色 EXECUTE。
-- 决策依据（team-lead 2026-12-04）：客服在系统内回复即可处理工单，拿到完整 email 不是必要条件；
-- 而 email 一旦进了浏览器历史 / 截图 / 聊天转发就是不可撤销的泄露。
create or replace function private.p3_mask_email(p_email text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_at int;
begin
  if p_email is null or p_email = '' then
    return null;
  end if;
  v_at := strpos(p_email, '@');
  if v_at <= 0 then
    return '***';
  end if;
  -- local part 只保留前 2 字符（不足 2 字符就保留实际长度），域名完整保留
  return left(p_email, least(2, v_at - 1)) || '***@' || substr(p_email, v_at + 1);
end;
$$;

-- 审计查询共用逻辑：p_actor_id 为 null 表示不限（全量，仅 super_admin 可用），
-- 非 null 表示只看该 actor。p3_audit_query 与 p3_audit_query_self 共用，避免口径漂移。
create or replace function private.p3_audit_rows(p_actor_id uuid, p_limit int, p_action text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_out jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id, 'actor_id', a.actor_id, 'actor_role', a.actor_role, 'actor_type', a.actor_type,
      'action', a.action, 'target_type', a.target_type, 'target_id', a.target_id, 'phase', a.phase,
      'before_state', a.before_state, 'after_state', a.after_state, 'detail', a.detail,
      'reason', a.reason, 'request_ip', a.request_ip, 'created_at', a.created_at)
      order by a.id desc), '[]'::jsonb)
    into v_out
    from (
      select * from public.admin_audit_log
       where (p_actor_id is null or actor_id = p_actor_id)
         and (p_action is null or action = p_action)
       order by id desc
       limit least(greatest(coalesce(p_limit, 100), 1), 1000)
    ) a;
  return v_out;
end;
$$;

-- 引导第一个超级管理员：只能由 postgres 经 psql 执行，不授予 service_role / authenticated
create or replace function private.p3_bootstrap_super_admin(p_user_id uuid, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_user_id is null then
    raise exception '缺少用户 id' using errcode = '22023';
  end if;
  if not exists (select 1 from auth.users u where u.id = p_user_id) then
    raise exception '目标用户不存在' using errcode = 'P0002';
  end if;
  insert into public.admin_roles (user_id, role, granted_by, grant_reason)
  values (p_user_id, 'super_admin', null, coalesce(p_reason, 'bootstrap'))
  returning id into v_id;
  perform private.p3_audit(null, 'system', 'role_grant', 'role', p_user_id::text, null,
    jsonb_build_object('role', 'super_admin', 'bootstrap', true), p_reason);
  return v_id;
end;
$$;

-- ---------- 10. 用户侧 RPC（普通登录用户只能用这三个） ----------
create or replace function public.p3_create_ticket(p_subject text, p_category text, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_ticket_id uuid;
begin
  if v_uid is null then
    raise exception '未登录' using errcode = '42501';
  end if;
  if p_subject is null or char_length(btrim(p_subject)) = 0 then
    raise exception '工单标题不能为空' using errcode = '22023';
  end if;
  if p_body is null or char_length(btrim(p_body)) = 0 then
    raise exception '工单内容不能为空' using errcode = '22023';
  end if;
  insert into public.support_tickets (user_id, subject, category)
  values (v_uid, btrim(p_subject), p_category)
  returning id into v_ticket_id;
  insert into public.support_ticket_messages (ticket_id, sender_id, sender_role, body)
  values (v_ticket_id, v_uid, 'user', p_body);
  perform private.p3_audit(v_uid, 'user', 'ticket_create', 'ticket', v_ticket_id::text, null,
    jsonb_build_object('category', p_category, 'status', 'open'), null);
  return jsonb_build_object('ticket_id', v_ticket_id, 'status', 'open');
end;
$$;

create or replace function public.p3_my_tickets()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_out jsonb;
begin
  if v_uid is null then
    raise exception '未登录' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.id, 'subject', t.subject, 'category', t.category, 'status', t.status,
      'priority', t.priority, 'created_at', t.created_at, 'updated_at', t.updated_at,
      'resolved_at', t.resolved_at, 'closed_at', t.closed_at)
      order by t.created_at desc), '[]'::jsonb)
    into v_out
    from public.support_tickets t
   where t.user_id = v_uid;
  return v_out;
end;
$$;

create or replace function public.p3_reply_ticket(p_ticket_id uuid, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_ticket public.support_tickets;
begin
  if v_uid is null then
    raise exception '未登录' using errcode = '42501';
  end if;
  if p_body is null or char_length(btrim(p_body)) = 0 then
    raise exception '回复内容不能为空' using errcode = '22023';
  end if;
  select * into v_ticket from public.support_tickets
   where id = p_ticket_id and user_id = v_uid for update;
  if not found then
    raise exception '工单不存在或无权访问' using errcode = 'P0002';
  end if;
  if v_ticket.status = 'closed' then
    raise exception '工单已关闭，不可继续回复' using errcode = '22023';
  end if;
  insert into public.support_ticket_messages (ticket_id, sender_id, sender_role, body)
  values (p_ticket_id, v_uid, 'user', p_body);
  if v_ticket.status = 'waiting_user' then
    update public.support_tickets set status = 'in_progress' where id = p_ticket_id;
  end if;
  perform private.p3_audit(v_uid, 'user', 'ticket_reply', 'ticket', p_ticket_id::text, null, null, null);
  return jsonb_build_object('ticket_id', p_ticket_id, 'replied', true);
end;
$$;

-- 用户确认关闭：只能关**自己的**、且**已被客服标记 resolved** 的工单。
-- 决策依据（team-lead 2026-12-04）：用户确认"问题解决了"是标准客服流程的一环；
-- 但允许从 open 直接关闭会让客服漏处理。closed 是终态，用户不能自行重开，只能新建工单。
create or replace function public.p3_close_ticket(p_ticket_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_ticket public.support_tickets;
  v_old_status text;
begin
  if v_uid is null then
    raise exception '未登录' using errcode = '42501';
  end if;
  select * into v_ticket from public.support_tickets
   where id = p_ticket_id and user_id = v_uid for update;
  if not found then
    raise exception '工单不存在或无权访问' using errcode = 'P0002';
  end if;
  v_old_status := v_ticket.status;
  if v_old_status <> 'resolved' then
    raise exception '只有客服已标记解决的工单才能由用户关闭（当前：%）', v_old_status
      using errcode = '22023';
  end if;
  update public.support_tickets
     set status = 'closed', closed_reason = coalesce(closed_reason, 'user_confirmed')
   where id = p_ticket_id
   returning * into v_ticket;
  perform private.p3_audit(v_uid, 'user', 'ticket_status_change', 'ticket', p_ticket_id::text,
    jsonb_build_object('status', v_old_status),
    jsonb_build_object('status', 'closed', 'by', 'user'), null);
  return jsonb_build_object('ticket_id', p_ticket_id, 'status', v_ticket.status);
end;
$$;

-- ---------- 11. 客服 RPC ----------
create or replace function public.p3_support_list_tickets(p_status text default null, p_limit int default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['support', 'super_admin']);
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.id, 'user_id', t.user_id, 'subject', t.subject, 'category', t.category,
      'status', t.status, 'priority', t.priority, 'assigned_to', t.assigned_to,
      'created_at', t.created_at, 'updated_at', t.updated_at)
      order by t.created_at desc), '[]'::jsonb)
    into v_out
    from (
      select * from public.support_tickets
       where p_status is null or status = p_status
       order by created_at desc
       limit least(greatest(coalesce(p_limit, 50), 1), 200)
    ) t;
  return v_out;
end;
$$;

-- 客服读用户信息的唯一入口：必须挂在某个工单上，且每次调用都写 profile_view 审计
create or replace function public.p3_support_ticket_detail(p_ticket_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_role text;
  v_ticket public.support_tickets;
  v_msgs jsonb;
  v_profile jsonb := '{}'::jsonb;
  v_email text;
begin
  v_uid := private.p3_require_role(array['support', 'super_admin']);
  v_role := private.p3_actor_role(v_uid);
  select * into v_ticket from public.support_tickets where id = p_ticket_id;
  if not found then
    raise exception '工单不存在' using errcode = 'P0002';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'sender_id', m.sender_id, 'sender_role', m.sender_role,
      'body', m.body, 'created_at', m.created_at) order by m.id), '[]'::jsonb)
    into v_msgs
    from public.support_ticket_messages m
   where m.ticket_id = p_ticket_id;
  -- email 明文只对 super_admin 可见；support / ops 一律脱敏（ab***@outlook.com）。
  -- 统一规则（team-lead 2026-12-04 终裁）：客服与运维排查需要的是"这个用户是谁 + 资料写了什么"，
  -- 两人都能用 user_id 定位，客服还能在系统内回复，完整 email 不是必要条件。
  select case when v_role = 'super_admin' then u.email else private.p3_mask_email(u.email) end
    into v_email from auth.users u where u.id = v_ticket.user_id;
  if to_regclass('public.p1_profiles') is not null then
    execute 'select coalesce(jsonb_build_object(''intro'', p.intro, ''expect'', p.expect), ''{}''::jsonb)
               from public.p1_profiles p where p.user_id = $1'
      into v_profile using v_ticket.user_id;
    v_profile := coalesce(v_profile, '{}'::jsonb);
  end if;
  perform private.p3_audit(v_uid, v_role, 'profile_view', 'user', v_ticket.user_id::text,
    null, jsonb_build_object('ticket_id', p_ticket_id, 'via', 'p3_support_ticket_detail'), null);
  return jsonb_build_object(
    'ticket', to_jsonb(v_ticket),
    'messages', v_msgs,
    'user', jsonb_build_object('user_id', v_ticket.user_id, 'email', v_email, 'profile', v_profile));
end;
$$;

create or replace function public.p3_support_reply(
  p_ticket_id uuid, p_body text, p_new_status text default null, p_priority text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_role text;
  v_ticket public.support_tickets;
  v_old_status text;
begin
  v_uid := private.p3_require_role(array['support', 'super_admin']);
  v_role := private.p3_actor_role(v_uid);
  if p_body is null or char_length(btrim(p_body)) = 0 then
    raise exception '回复内容不能为空' using errcode = '22023';
  end if;
  select * into v_ticket from public.support_tickets where id = p_ticket_id for update;
  if not found then
    raise exception '工单不存在' using errcode = 'P0002';
  end if;
  if v_ticket.status = 'closed' then
    raise exception '工单已关闭，不可继续处理' using errcode = '22023';
  end if;
  v_old_status := v_ticket.status;
  insert into public.support_ticket_messages (ticket_id, sender_id, sender_role, body)
  values (p_ticket_id, v_uid, 'support', p_body);
  update public.support_tickets
     set status = coalesce(p_new_status, status),
         priority = coalesce(p_priority, priority),
         assigned_to = coalesce(assigned_to, v_uid),
         assigned_at = coalesce(assigned_at, now())
   where id = p_ticket_id
   returning * into v_ticket;
  perform private.p3_audit(v_uid, v_role, 'ticket_reply', 'ticket', p_ticket_id::text, null, null, null);
  if v_old_status is distinct from v_ticket.status then
    perform private.p3_audit(v_uid, v_role, 'ticket_status_change', 'ticket', p_ticket_id::text,
      jsonb_build_object('status', v_old_status),
      jsonb_build_object('status', v_ticket.status), null);
  end if;
  return jsonb_build_object('ticket_id', v_ticket.id, 'status', v_ticket.status,
    'priority', v_ticket.priority, 'assigned_to', v_ticket.assigned_to);
end;
$$;

-- ---------- 12. 运维 / 超管 RPC ----------
create or replace function public.p3_list_roles()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'user_id', r.user_id, 'role', r.role, 'granted_by', r.granted_by,
      'grant_reason', r.grant_reason, 'granted_at', r.granted_at,
      'revoked_at', r.revoked_at, 'revoked_by', r.revoked_by, 'revoke_reason', r.revoke_reason)
      order by r.granted_at desc), '[]'::jsonb)
    into v_out
    from public.admin_roles r;
  return v_out;
end;
$$;

create or replace function public.p3_grant_role(p_user_id uuid, p_role text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_actor text;
  v_id uuid;
begin
  v_uid := private.p3_require_role(array['super_admin']);
  v_actor := private.p3_actor_role(v_uid);
  if p_user_id is null then
    raise exception '缺少目标用户' using errcode = '22023';
  end if;
  if p_user_id = v_uid then
    raise exception '不可修改自己的角色（防自我提权）' using errcode = '42501';
  end if;
  if p_role is null or p_role not in ('ops', 'support', 'super_admin') then
    raise exception '非法角色：%', p_role using errcode = '22023';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) = 0 then
    raise exception '必须填写授予原因' using errcode = '22023';
  end if;
  if not exists (select 1 from auth.users u where u.id = p_user_id) then
    raise exception '目标用户不存在' using errcode = 'P0002';
  end if;
  insert into public.admin_roles (user_id, role, granted_by, grant_reason)
  values (p_user_id, p_role, v_uid, btrim(p_reason))
  returning id into v_id;
  perform private.p3_audit(v_uid, v_actor, 'role_grant', 'role', p_user_id::text, null,
    jsonb_build_object('role', p_role, 'grant_reason', btrim(p_reason)), btrim(p_reason));
  return jsonb_build_object('id', v_id, 'user_id', p_user_id, 'role', p_role, 'replayed', false);
end;
$$;

create or replace function public.p3_revoke_role(p_user_id uuid, p_role text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_actor text;
  v_id uuid;
begin
  v_uid := private.p3_require_role(array['super_admin']);
  v_actor := private.p3_actor_role(v_uid);
  if p_user_id is null then
    raise exception '缺少目标用户' using errcode = '22023';
  end if;
  if p_user_id = v_uid then
    raise exception '不可修改自己的角色（防自我提权）' using errcode = '42501';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) = 0 then
    raise exception '必须填写撤销原因' using errcode = '22023';
  end if;
  if p_role = 'super_admin'
     and (select count(*) from public.admin_roles
           where role = 'super_admin' and revoked_at is null) <= 1 then
    raise exception '不能撤销最后一个超级管理员' using errcode = '22023';
  end if;
  update public.admin_roles
     set revoked_at = now(), revoked_by = v_uid, revoke_reason = btrim(p_reason)
   where user_id = p_user_id and role = p_role and revoked_at is null
   returning id into v_id;
  if v_id is null then
    raise exception '没有可撤销的有效授予记录' using errcode = 'P0002';
  end if;
  perform private.p3_audit(v_uid, v_actor, 'role_revoke', 'role', p_user_id::text,
    jsonb_build_object('role', p_role), jsonb_build_object('revoked', true), btrim(p_reason));
  return jsonb_build_object('id', v_id, 'user_id', p_user_id, 'role', p_role, 'revoked', true);
end;
$$;

create or replace function public.p3_ban_user(p_user_id uuid, p_reason text, p_expires_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_actor text;
  v_id uuid;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  v_actor := private.p3_actor_role(v_uid);
  if p_user_id is null then
    raise exception '缺少目标用户' using errcode = '22023';
  end if;
  if p_user_id = v_uid then
    raise exception '不可封禁自己' using errcode = '42501';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) = 0 then
    raise exception '必须填写封禁原因' using errcode = '22023';
  end if;
  if v_actor <> 'super_admin'
     and exists (select 1 from public.admin_roles r
                  where r.user_id = p_user_id and r.role = 'super_admin' and r.revoked_at is null) then
    raise exception '只有超级管理员可以封禁超级管理员' using errcode = '42501';
  end if;
  if not exists (select 1 from auth.users u where u.id = p_user_id) then
    raise exception '目标用户不存在' using errcode = 'P0002';
  end if;
  insert into public.admin_user_bans (user_id, reason, banned_by, expires_at)
  values (p_user_id, btrim(p_reason), v_uid, p_expires_at)
  returning id into v_id;
  perform private.p3_audit(v_uid, v_actor, 'user_ban', 'ban', p_user_id::text, null,
    jsonb_build_object('reason', btrim(p_reason), 'expires_at', p_expires_at), btrim(p_reason));
  return jsonb_build_object('id', v_id, 'user_id', p_user_id, 'banned', true);
end;
$$;

create or replace function public.p3_unban_user(p_user_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_actor text;
  v_id uuid;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  v_actor := private.p3_actor_role(v_uid);
  if p_reason is null or char_length(btrim(p_reason)) = 0 then
    raise exception '必须填写解封原因' using errcode = '22023';
  end if;
  update public.admin_user_bans
     set revoked_at = now(), revoked_by = v_uid, revoke_reason = btrim(p_reason)
   where user_id = p_user_id and revoked_at is null
   returning id into v_id;
  if v_id is null then
    raise exception '没有生效中的封禁记录' using errcode = 'P0002';
  end if;
  perform private.p3_audit(v_uid, v_actor, 'user_unban', 'ban', p_user_id::text,
    jsonb_build_object('banned', true), jsonb_build_object('banned', false), btrim(p_reason));
  return jsonb_build_object('id', v_id, 'user_id', p_user_id, 'banned', false);
end;
$$;

create or replace function public.p3_list_bans()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'user_id', b.user_id, 'reason', b.reason, 'banned_by', b.banned_by,
      'created_at', b.created_at, 'expires_at', b.expires_at,
      'revoked_at', b.revoked_at, 'revoked_by', b.revoked_by, 'revoke_reason', b.revoke_reason)
      order by b.created_at desc), '[]'::jsonb)
    into v_out
    from public.admin_user_bans b;
  return v_out;
end;
$$;

-- 运维查看用户资料的唯一入口：每次调用都写 profile_view 审计（与客服快照同一原则）
-- PII 暴露范围（email / intro / expect）待产品确认，见 契约.md §8。
create or replace function public.p3_ops_user_snapshot(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_role text;
  v_email text;
  v_profile jsonb := '{}'::jsonb;
  v_banned boolean := false;
  v_ban jsonb := null;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  v_role := private.p3_actor_role(v_uid);
  if p_user_id is null then
    raise exception '缺少目标用户' using errcode = '22023';
  end if;
  -- 与客服快照同一原则：email 明文只对 super_admin 可见，ops 脱敏
  select case when v_role = 'super_admin' then u.email else private.p3_mask_email(u.email) end
    into v_email from auth.users u where u.id = p_user_id;
  if v_email is null and not exists (select 1 from auth.users u where u.id = p_user_id) then
    raise exception '用户不存在' using errcode = 'P0002';
  end if;
  if to_regclass('public.p1_profiles') is not null then
    execute 'select coalesce(jsonb_build_object(''intro'', p.intro, ''expect'', p.expect), ''{}''::jsonb)
               from public.p1_profiles p where p.user_id = $1'
      into v_profile using p_user_id;
    v_profile := coalesce(v_profile, '{}'::jsonb);
  end if;
  select to_jsonb(b) into v_ban
    from public.admin_user_bans b
   where b.user_id = p_user_id and b.revoked_at is null
     and (b.expires_at is null or b.expires_at > now())
   limit 1;
  v_banned := v_ban is not null;
  perform private.p3_audit(v_uid, v_role, 'profile_view', 'user', p_user_id::text,
    null, jsonb_build_object('via', 'p3_ops_user_snapshot'), null);
  return jsonb_build_object('user_id', p_user_id, 'email', v_email, 'profile', v_profile,
    'banned', v_banned, 'ban', v_ban);
end;
$$;

create or replace function public.p3_get_model_config()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', c.id, 'purpose', c.purpose, 'provider', c.provider, 'model', c.model,
      'params', c.params, 'is_active', c.is_active, 'budget_cny', c.budget_cny,
      'updated_by', c.updated_by, 'updated_at', c.updated_at)
      order by c.purpose, c.provider, c.model), '[]'::jsonb)
    into v_out
    from public.llm_model_config c;
  return v_out;
end;
$$;

create or replace function public.p3_set_model_config(
  p_purpose text, p_provider text, p_model text,
  p_params jsonb default '{}'::jsonb, p_is_active boolean default true,
  p_budget_cny numeric default null, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_actor text;
  v_id uuid;
  v_old public.llm_model_config;
  v_found boolean := false;
  v_before jsonb;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  v_actor := private.p3_actor_role(v_uid);
  if p_reason is null or char_length(btrim(p_reason)) = 0 then
    raise exception '必须填写变更原因' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_params, '{}'::jsonb)) <> 'object' then
    raise exception 'params 必须是 JSON 对象' using errcode = '22023';
  end if;
  select * into v_old from public.llm_model_config
   where purpose = p_purpose and provider = p_provider and model = p_model;
  v_found := found;
  v_before := case when v_found then to_jsonb(v_old) else null end;
  insert into public.llm_model_config (purpose, provider, model, params, is_active, budget_cny, updated_by)
  values (p_purpose, p_provider, p_model, coalesce(p_params, '{}'::jsonb),
          coalesce(p_is_active, true), p_budget_cny, v_uid)
  on conflict (purpose, provider, model) do update
     set params = excluded.params,
         is_active = excluded.is_active,
         budget_cny = excluded.budget_cny,
         updated_by = excluded.updated_by
  returning id into v_id;
  perform private.p3_audit(v_uid, v_actor, 'model_config_change', 'model_config',
    p_purpose || '/' || p_provider || '/' || p_model, v_before,
    jsonb_build_object('params', coalesce(p_params, '{}'::jsonb),
                       'is_active', coalesce(p_is_active, true),
                       'budget_cny', p_budget_cny),
    btrim(p_reason));
  return jsonb_build_object('id', v_id, 'created', not v_found);
end;
$$;

create or replace function public.p3_llm_usage_summary(p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  select coalesce(jsonb_agg(jsonb_build_object(
      'purpose', s.purpose, 'provider', s.provider, 'model', s.model,
      'calls', s.calls, 'succeeded', s.succeeded, 'failed', s.failed,
      'prompt_tokens', s.prompt_tokens, 'completion_tokens', s.completion_tokens,
      'total_tokens', s.total_tokens, 'cost_cny', s.cost_cny,
      'unpriced_calls', s.unpriced_calls)
      order by s.cost_cny desc), '[]'::jsonb)
    into v_out
    from (
      select u.purpose, u.provider, u.model,
             count(*) as calls,
             count(*) filter (where u.status = 'ok') as succeeded,
             count(*) filter (where u.status <> 'ok') as failed,
             sum(u.prompt_tokens) as prompt_tokens,
             sum(u.completion_tokens) as completion_tokens,
             sum(u.total_tokens) as total_tokens,
             -- cost_cny 可空：全为 null 时 sum 返回 null，这里归一成 0 并单独给 unpriced_calls
             coalesce(sum(u.cost_cny), 0) as cost_cny,
             count(*) filter (where u.cost_cny is null) as unpriced_calls
        from public.llm_usage u
       where u.created_at >= p_from and u.created_at < p_to
       group by u.purpose, u.provider, u.model
    ) s;
  return v_out;
end;
$$;

create or replace function public.p3_export_llm_usage(
  p_from timestamptz, p_to timestamptz, p_limit int default 1000)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_actor text;
  v_out jsonb;
  v_rows int;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  v_actor := private.p3_actor_role(v_uid);
  select coalesce(jsonb_agg(jsonb_build_object(
      'request_id', u.request_id, 'user_id', u.user_id, 'purpose', u.purpose,
      'provider', u.provider, 'model', u.model, 'endpoint', u.endpoint,
      'prompt_tokens', u.prompt_tokens,
      'completion_tokens', u.completion_tokens, 'total_tokens', u.total_tokens,
      'cost_cny', u.cost_cny, 'priced', u.priced, 'status', u.status,
      'error_kind', u.error_kind, 'latency_ms', u.latency_ms, 'attempts', u.attempts,
      'created_at', u.created_at)
      order by u.created_at desc), '[]'::jsonb)
    into v_out
    from (
      select * from public.llm_usage
       where created_at >= p_from and created_at < p_to
       order by created_at desc
       limit least(greatest(coalesce(p_limit, 1000), 1), 5000)
    ) u;
  v_rows := case when jsonb_typeof(v_out) = 'array' then jsonb_array_length(v_out) else 0 end;
  perform private.p3_audit(v_uid, v_actor, 'data_export', 'export', 'llm_usage', null,
    jsonb_build_object('from', p_from, 'to', p_to, 'rows', v_rows), null);
  return v_out;
end;
$$;

-- 全量审计：仅 super_admin。过滤与投影逻辑在 private.p3_audit_rows 里，与自查入口共用。
create or replace function public.p3_audit_query(p_limit int default 100, p_action text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
begin
  v_uid := private.p3_require_role(array['super_admin']);
  return private.p3_audit_rows(null, p_limit, p_action);
end;
$$;

-- 审计自查：ops + super_admin。**硬约束 actor_id = 自己的 uid**，签名里没有任何 actor 参数，
-- 因此无法被调用方绕过。理由（team-lead 2026-12-04）：运维排查的真实需求是"我刚才那个操作成功了吗"，
-- 而不是"我要看别人的操作"；给全量视野等于能反推超管与其他人的行为。
create or replace function public.p3_audit_query_self(p_limit int default 100, p_action text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  return private.p3_audit_rows(v_uid, p_limit, p_action);
end;
$$;

-- ---------- 13. LLM 层写入入口（仅 service_role） ----------
-- 参数与 backend/llm/usage.cjs 的 UsageEntry 一一对应（驼峰 -> p_ 前缀）：
--   at -> p_created_at / purpose / provider / model / endpoint / status / errorKind -> p_error_kind
--   promptTokens / completionTokens / totalTokens / costCny（可 null）/ priced / latencyMs / attempts / requestId（可 null）
create or replace function public.p3_record_llm_usage(
  p_request_id uuid, p_user_id uuid, p_purpose text, p_provider text, p_model text,
  p_endpoint text, p_prompt_tokens int, p_completion_tokens int, p_total_tokens int,
  p_cost_cny numeric, p_priced boolean, p_status text,
  p_error_kind text default null, p_latency_ms int default null, p_attempts int default 1,
  p_created_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text;
  v_id bigint;
begin
  v_role := coalesce(nullif(auth.role(), ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  if v_role <> 'service_role' then
    raise exception '仅 service_role 可写入 LLM 用量' using errcode = '42501';
  end if;
  -- request_id 为 null 时不做幂等去重（llm 层的 entry.requestId 允许 null）
  insert into public.llm_usage
    (request_id, user_id, purpose, provider, model, endpoint, prompt_tokens, completion_tokens,
     total_tokens, cost_cny, priced, status, error_kind, latency_ms, attempts, created_at)
  values
    (p_request_id, p_user_id, p_purpose, p_provider, p_model, p_endpoint, p_prompt_tokens,
     p_completion_tokens, p_total_tokens, p_cost_cny, coalesce(p_priced, p_cost_cny is not null),
     p_status, p_error_kind, p_latency_ms, coalesce(p_attempts, 1), coalesce(p_created_at, now()))
  on conflict (request_id) do nothing
  returning id into v_id;
  if v_id is null then
    return jsonb_build_object('replayed', true);
  end if;
  return jsonb_build_object('id', v_id, 'replayed', false);
end;
$$;

-- ---------- 13b. 服务端事件审计（仅 service_role） ----------
-- 用途：登录失败 / 鉴权拒绝 / 登出这类"没走到业务 RPC"的路径没有数据库会话，
-- 由后台服务用 service_role 追加一条审计。
-- 为什么需要这个例外（team-lead 2026-12-04 接受）：登录失败、鉴权拒绝恰恰是最需要留痕的安全事件
-- ——它们就是攻击尝试的证据。只落 stderr 的话服务重启就没了、也无法查询，等于安全事件无痕。
-- 边界（最小必要例外，不是开口子）：
--   1) 动作必须在下面的服务端事件白名单内，业务变更动作（role_grant / user_ban / profile_view /
--      data_export / model_config_change / ticket_* 等）一律拒绝——业务变更只能由对应 RPC 在同事务内写；
--   2) 只能追加：表无 INSERT 授权、append-only 触发器禁改删，service_role 也改不了一个字节；
--   3) 不能绕过本函数直插表（无表级 INSERT 授权）。
create or replace function public.p3_audit_event(
  p_actor_id uuid, p_actor_role text, p_action text,
  p_target_type text, p_target_id text, p_detail jsonb default '{}'::jsonb,
  p_phase text default 'result')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text;
begin
  v_role := coalesce(nullif(auth.role(), ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  if v_role <> 'service_role' then
    raise exception '仅 service_role 可写服务端事件审计' using errcode = '42501';
  end if;
  -- 服务端事件白名单：业务变更动作不得出现在这里
  if p_action is null or p_action not in (
    'login_success', 'login_failed', 'login_denied', 'logout', 'authz_denied',
    'ops_user_list', 'ops_user_detail', 'ticket_transition_rejected') then
    raise exception 'p3_audit_event 只能写服务端事件动作，收到：%', p_action using errcode = '22023';
  end if;
  perform private.p3_audit(p_actor_id, p_actor_role, p_action, p_target_type, p_target_id,
    null, null, null, coalesce(p_detail, '{}'::jsonb), coalesce(p_phase, 'result'));
  return jsonb_build_object('recorded', true);
end;
$$;

-- ---------- 14. 表级权限：anon / authenticated 零授权 ----------
revoke all on public.admin_roles from public, anon, authenticated;
revoke all on public.admin_audit_log from public, anon, authenticated;
revoke all on public.admin_user_bans from public, anon, authenticated;
revoke all on public.support_tickets from public, anon, authenticated;
revoke all on public.support_ticket_messages from public, anon, authenticated;
revoke all on public.llm_model_config from public, anon, authenticated;
revoke all on public.llm_usage from public, anon, authenticated;

-- service_role 只给只读（旁证读取 / 报表）；写操作一律走 RPC，service_role 也没有直接写权限
grant select on public.admin_roles to service_role;
grant select on public.admin_audit_log to service_role;
grant select on public.admin_user_bans to service_role;
grant select on public.support_tickets to service_role;
grant select on public.support_ticket_messages to service_role;
grant select on public.llm_model_config to service_role;
grant select on public.llm_usage to service_role;

-- ---------- 15. RLS：全部开启，且故意不建任何 permissive 策略 ----------
-- 无策略 + 无表级授权 = 对 anon / authenticated 默认全拒；owner（postgres）执行的
-- security definer 函数不受影响，这就是 RPC 能读写的唯一原因。不使用 force row level security，
-- 否则 owner 也会被策略拦住，RPC 无法工作。
alter table public.admin_roles enable row level security;
alter table public.admin_audit_log enable row level security;
alter table public.admin_user_bans enable row level security;
alter table public.support_tickets enable row level security;
alter table public.support_ticket_messages enable row level security;
alter table public.llm_model_config enable row level security;
alter table public.llm_usage enable row level security;

-- ---------- 16. 函数权限 ----------
revoke all on function private.p3_append_only() from public, anon, authenticated;
revoke all on function private.p3_admin_roles_guard() from public, anon, authenticated;
revoke all on function private.p3_ban_guard() from public, anon, authenticated;
revoke all on function private.p3_model_config_guard() from public, anon, authenticated;
revoke all on function private.p3_ticket_guard() from public, anon, authenticated;
revoke all on function private.p3_require_role(text[]) from public, anon, authenticated;
revoke all on function private.p3_actor_role(uuid) from public, anon, authenticated;
revoke all on function private.p3_mask_email(text) from public, anon, authenticated;
revoke all on function private.p3_audit_rows(uuid, int, text) from public, anon, authenticated;
revoke all on function private.p3_audit(uuid, text, text, text, text, jsonb, jsonb, text, jsonb, text) from public, anon, authenticated;
revoke all on function private.p3_bootstrap_super_admin(uuid, text) from public, anon, authenticated, service_role;

revoke all on function public.p3_create_ticket(text, text, text) from public, anon;
revoke all on function public.p3_my_tickets() from public, anon;
revoke all on function public.p3_reply_ticket(uuid, text) from public, anon;
revoke all on function public.p3_close_ticket(uuid) from public, anon;
revoke all on function public.p3_support_list_tickets(text, int) from public, anon;
revoke all on function public.p3_support_ticket_detail(uuid) from public, anon;
revoke all on function public.p3_support_reply(uuid, text, text, text) from public, anon;
revoke all on function public.p3_list_roles() from public, anon;
revoke all on function public.p3_grant_role(uuid, text, text) from public, anon;
revoke all on function public.p3_revoke_role(uuid, text, text) from public, anon;
revoke all on function public.p3_ban_user(uuid, text, timestamptz) from public, anon;
revoke all on function public.p3_unban_user(uuid, text) from public, anon;
revoke all on function public.p3_list_bans() from public, anon;
revoke all on function public.p3_ops_user_snapshot(uuid) from public, anon;
revoke all on function public.p3_get_model_config() from public, anon;
revoke all on function public.p3_set_model_config(text, text, text, jsonb, boolean, numeric, text) from public, anon;
revoke all on function public.p3_llm_usage_summary(timestamptz, timestamptz) from public, anon;
revoke all on function public.p3_export_llm_usage(timestamptz, timestamptz, int) from public, anon;
revoke all on function public.p3_audit_query(int, text) from public, anon;
revoke all on function public.p3_audit_query_self(int, text) from public, anon;
revoke all on function public.p3_record_llm_usage(uuid, uuid, text, text, text, text, int, int, int, numeric, boolean, text, text, int, int, timestamptz) from public, anon, authenticated;
revoke all on function public.p3_audit_event(uuid, text, text, text, text, jsonb, text) from public, anon, authenticated;

-- 用户侧：任何已登录用户都能提交/查看自己的工单（函数内按 auth.uid() 限定范围）
grant execute on function public.p3_create_ticket(text, text, text) to authenticated, service_role;
grant execute on function public.p3_my_tickets() to authenticated, service_role;
grant execute on function public.p3_reply_ticket(uuid, text) to authenticated, service_role;
grant execute on function public.p3_close_ticket(uuid) to authenticated, service_role;
-- 客服 / 运维 / 超管：函数内用 private.p3_require_role 二次校验，角色不足直接 42501
grant execute on function public.p3_support_list_tickets(text, int) to authenticated, service_role;
grant execute on function public.p3_support_ticket_detail(uuid) to authenticated, service_role;
grant execute on function public.p3_support_reply(uuid, text, text, text) to authenticated, service_role;
grant execute on function public.p3_list_roles() to authenticated, service_role;
grant execute on function public.p3_grant_role(uuid, text, text) to authenticated, service_role;
grant execute on function public.p3_revoke_role(uuid, text, text) to authenticated, service_role;
grant execute on function public.p3_ban_user(uuid, text, timestamptz) to authenticated, service_role;
grant execute on function public.p3_unban_user(uuid, text) to authenticated, service_role;
grant execute on function public.p3_list_bans() to authenticated, service_role;
grant execute on function public.p3_ops_user_snapshot(uuid) to authenticated, service_role;
grant execute on function public.p3_get_model_config() to authenticated, service_role;
grant execute on function public.p3_set_model_config(text, text, text, jsonb, boolean, numeric, text) to authenticated, service_role;
grant execute on function public.p3_llm_usage_summary(timestamptz, timestamptz) to authenticated, service_role;
grant execute on function public.p3_export_llm_usage(timestamptz, timestamptz, int) to authenticated, service_role;
grant execute on function public.p3_audit_query(int, text) to authenticated, service_role;
grant execute on function public.p3_audit_query_self(int, text) to authenticated, service_role;
-- LLM 用量写入与服务端事件审计：只给 service_role（函数内还会再校验一次 JWT role）
grant execute on function public.p3_record_llm_usage(uuid, uuid, text, text, text, text, int, int, int, numeric, boolean, text, text, int, int, timestamptz) to service_role;
grant execute on function public.p3_audit_event(uuid, text, text, text, text, jsonb, text) to service_role;

comment on table public.admin_roles is 'P3 后台角色授予；软撤销，不可物理删除；仅 super_admin 经 RPC 可变更';
comment on table public.admin_audit_log is 'P3 后台审计；append-only，连 owner 与 service_role 也不可改删；service_role 只能经 p3_audit_event 追加枚举内的事件';
comment on table public.llm_usage is 'LLM 用量与账单归因；append-only；仅 service_role 经 p3_record_llm_usage 写入；cost_cny 可空表示未计价/不可归因';

-- ---------- 17. LLM 提供商注册表（中转站） ----------
-- 谁读：仅 p3_get_provider_registry()（ops / super_admin）。
-- 谁写：仅 p3_set_provider_registry()（ops / super_admin），同事务写 provider_registry_change 审计。
-- 严禁在本表存放任何 provider 密钥：api_key 只走服务端环境变量 LLM_API_KEY_<NAME>。
-- base_url 可留空回退 LLM_BASE_URL_<NAME>；proxy 只存在本表（无 env 约定）。
create table if not exists public.llm_provider_registry (
  name text primary key check (name ~ '^[a-z][a-z0-9_]{0,59}$'),
  base_url text check (base_url is null or char_length(base_url) between 1 and 300),
  proxy text check (proxy is null or char_length(proxy) between 1 and 300),
  is_active boolean not null default true,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function private.p3_provider_registry_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception '提供商注册表不可删除，请把 is_active 置为 false' using errcode = '42501';
  end if;
  if new.name is distinct from old.name or new.created_at is distinct from old.created_at then
    raise exception '提供商的 name / created_at 不可修改' using errcode = '42501';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists p3_llm_provider_registry_guard on public.llm_provider_registry;
create trigger p3_llm_provider_registry_guard
  before update or delete on public.llm_provider_registry
  for each row execute function private.p3_provider_registry_guard();

create or replace function public.p3_get_provider_registry()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  select coalesce(jsonb_agg(jsonb_build_object(
      'name', r.name, 'base_url', r.base_url, 'proxy', r.proxy,
      'is_active', r.is_active, 'updated_by', r.updated_by, 'updated_at', r.updated_at)
      order by r.name), '[]'::jsonb)
    into v_out
    from public.llm_provider_registry r;
  return v_out;
end;
$$;

create or replace function public.p3_set_provider_registry(
  p_name text, p_base_url text, p_proxy text,
  p_is_active boolean default true, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_actor text;
  v_old public.llm_provider_registry;
  v_found boolean := false;
  v_before jsonb;
begin
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  v_actor := private.p3_actor_role(v_uid);
  if p_reason is null or char_length(btrim(p_reason)) = 0 then
    raise exception '必须填写变更原因' using errcode = '22023';
  end if;
  select * into v_old from public.llm_provider_registry where name = p_name;
  v_found := found;
  v_before := case when v_found then to_jsonb(v_old) else null end;
  insert into public.llm_provider_registry (name, base_url, proxy, is_active, updated_by)
  values (p_name, p_base_url, p_proxy, coalesce(p_is_active, true), v_uid)
  on conflict (name) do update
     set base_url = excluded.base_url,
         proxy = excluded.proxy,
         is_active = excluded.is_active,
         updated_by = excluded.updated_by;
  perform private.p3_audit(v_uid, v_actor, 'provider_registry_change', 'provider_registry',
    p_name, v_before,
    jsonb_build_object('base_url', p_base_url, 'proxy', p_proxy, 'is_active', coalesce(p_is_active, true)),
    btrim(p_reason));
  return jsonb_build_object('name', p_name, 'created', not v_found);
end;
$$;

revoke all on public.llm_provider_registry from public, anon, authenticated;
grant select on public.llm_provider_registry to service_role;
alter table public.llm_provider_registry enable row level security;

revoke all on function private.p3_provider_registry_guard() from public, anon, authenticated;
revoke all on function public.p3_get_provider_registry() from public, anon;
revoke all on function public.p3_set_provider_registry(text, text, text, boolean, text) from public, anon;
grant execute on function public.p3_get_provider_registry() to authenticated, service_role;
grant execute on function public.p3_set_provider_registry(text, text, text, boolean, text) to authenticated, service_role;

comment on table public.llm_provider_registry is 'LLM 提供商注册表（中转站）；api_key 严禁入库，只走环境变量 LLM_API_KEY_<NAME>；不可物理删除，用 is_active 停用';

commit;
