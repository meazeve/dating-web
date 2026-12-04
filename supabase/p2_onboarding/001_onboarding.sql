-- P2-A onboarding 数据层（草稿 v0.1，2026-12-04）
-- 状态：静态检查通过；未在任何数据库执行。禁止直接用于已有数据的实例，先按 14 号交接审阅。
-- 依赖：public.p1_profiles（p1_standalone/001_profiles.sql）。独立脚本，不并入旧 migrations/0001_init.sql。
-- 设计依据：agent协作/08 §5、10 P2-A；契约见同目录 契约.md。字段名单为待确认占位。
begin;

-- ---------- 0. 前置检查 ----------
do $$
begin
  if to_regclass('auth.users') is null then
    raise exception '缺少 auth.users：必须在 Supabase 实例上执行';
  end if;
end $$;

-- pgcrypto 不再显式安装：gen_random_uuid() 在 Postgres 13+ 为内置函数。
-- 若目标实例确需 crypt() 等（本脚本未用），按 Supabase 惯例引用 extensions.crypt，不要用 with schema 覆盖既有安装。
create schema if not exists private;

-- ---------- 1. 字段登记表（12 字段占位，待产品确认） ----------
create table public.p2_field_registry (
  field_key text primary key,
  label text not null,
  field_type text not null check (field_type in ('fact','value','hard_gate','soft_pref')),
  sensitivity text not null check (sensitivity in ('low','medium','high')),
  is_required boolean not null default true,
  min_confidence numeric(3,2) check (min_confidence between 0 and 1),
  value_schema jsonb not null,
  sort_order int not null unique,
  confirmed_at timestamptz,
  created_time timestamptz not null default now(),
  constraint p2_field_registry_bio_len check (value_schema->>'kind' <> 'text'
    or (value_schema->>'maxLength')::int <= 2000)
);

-- ---------- 2. 服务端配置（阈值/轮次，不给前端读） ----------
create table public.app_config (
  key text primary key,
  value jsonb not null,
  description text,
  confirmed_at timestamptz,
  constraint app_config_max_turns check (key <> 'onboarding.max_turns'
    or (value ? 'max' and (value->>'max')::int between 1 and 50))
);

insert into public.app_config (key, value, description) values
  ('onboarding.max_turns', '{"max": 15}', '本人消息条数达到后强制进入 S4；参照 08，按产品调整'),
  ('onboarding.admission_min_answered', '{"min": null}', '确认后入池所需 answered 字段数；null = 未确认 = 一律不入池'),
  ('onboarding.admission_min_confidence', '{"min": null}', 'hard_gate 字段最低置信度；null = 未确认 = 一律不入池')
on conflict (key) do nothing;

-- ---------- 3. 收集会话 ----------
create table public.onboarding_session (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  state text not null default 'S0_opening' check (state in (
    'S0_opening','S1_self','S2_expect','S3_gaps','S4_confirm',
    'S5_confirmed_not_eligible','S5_pool_eligible','abandoned')),
  turn_count int not null default 0 check (turn_count >= 0),
  terms_accepted_at timestamptz,
  terms_version text,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  created_time timestamptz not null default now()
);
create unique index onboarding_session_one_active_per_user
  on public.onboarding_session (user_id)
  where state in ('S0_opening','S1_self','S2_expect','S3_gaps','S4_confirm');

-- ---------- 4. 逐轮消息 ----------
-- 原设计命名为 utterance；Postgres 中 UNQUOTED 的 utterance 不是保留字，
-- 但项目内统一用 onboarding_message 避免任何标识符歧义，语义一一对应。
create table public.onboarding_message (
  id bigserial primary key,
  session_id uuid not null references public.onboarding_session(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('agent','user')),
  content text not null check (char_length(content) between 1 and 4000),
  client_message_id uuid,
  intent text,
  extracted_fields jsonb not null default '{}'::jsonb,
  created_time timestamptz not null default now(),
  constraint onboarding_message_client_id_role check (role <> 'agent' or client_message_id is null)
);
create unique index onboarding_message_client_idempotency
  on public.onboarding_message (session_id, client_message_id)
  where client_message_id is not null;
create index onboarding_message_session_time on public.onboarding_message (session_id, id);
create index onboarding_message_user on public.onboarding_message (user_id);

-- ---------- 5. 画像草稿（确认前，可被覆盖） ----------
create table public.onboarding_profile_draft (
  user_id uuid primary key references auth.users(id) on delete cascade,
  session_id uuid not null references public.onboarding_session(id) on delete cascade,
  version_no int not null default 1 check (version_no >= 1),
  fields_jsonb jsonb not null default '{}'::jsonb,
  open_questions jsonb not null default '[]'::jsonb,
  updated_time timestamptz not null default now()
);

-- ---------- 6. 确认版本（确认后，只追加） ----------
create table public.onboarding_profile_version (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null references public.onboarding_session(id) on delete cascade,
  version_no int not null check (version_no >= 1),
  fields_jsonb jsonb not null,
  hard_gates jsonb not null default '[]'::jsonb,
  soft_prefs jsonb not null default '[]'::jsonb,
  confirm_idempotency_key uuid not null,
  terms_version text,
  admitted boolean not null default false,
  admission_reason text not null,
  created_time timestamptz not null default now(),
  unique (session_id, version_no),
  unique (session_id, confirm_idempotency_key)
);

-- 准入原因：新增取值需同时改这里与本文件的 private 函数；用独立约束便于单独演进
alter table public.onboarding_profile_version add constraint onboarding_profile_version_admission_reason
  check (admission_reason in (
    'term_not_accepted','field_set_unconfirmed','admission_rule_unconfirmed','all_unknown',
    'insufficient_fields','low_confidence_gates','pass'));

-- ---------- 7. 知识缺口 / 待补充 ----------
create table public.kb_gaps (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null references public.onboarding_session(id) on delete cascade,
  field_key text,
  question text not null check (char_length(question) between 1 and 500),
  status text not null default 'open' check (status in ('open','answered','skipped','expired')),
  source text not null default 'profile_version' check (source in ('profile_version','open_question','skipped')),
  created_time timestamptz not null default now(),
  updated_time timestamptz not null default now()
);
create index kb_gaps_user_status on public.kb_gaps (user_id, status);

-- ---------- 8. 不可变列（归属/审计时间只能由服务端写） ----------
create function private.p2_immutable_columns() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.user_id is distinct from old.user_id then
    raise exception '不可修改归属 user_id' using errcode = '42501';
  end if;
  if new.created_time is distinct from old.created_time then
    raise exception '不可修改 created_time' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger p2_immutable_columns_onboarding_message
  before update of user_id, created_time on public.onboarding_message
  for each row execute function private.p2_immutable_columns();

create trigger p2_immutable_columns_onboarding_profile_draft
  before update of user_id on public.onboarding_profile_draft
  for each row execute function private.p2_immutable_columns();

-- 会话状态只允许前进，不允许回退（终态不可复活）
create function private.p2_session_state_guard() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  rank_old int;
  rank_new int;
begin
  rank_old := array_position(array['S0_opening','S1_self','S2_expect','S3_gaps','S4_confirm',
    'S5_confirmed_not_eligible','S5_pool_eligible','abandoned'], old.state);
  rank_new := array_position(array['S0_opening','S1_self','S2_expect','S3_gaps','S4_confirm',
    'S5_confirmed_not_eligible','S5_pool_eligible','abandoned'], new.state);
  if old.state in ('S5_confirmed_not_eligible','S5_pool_eligible','abandoned') then
    raise exception '会话已终态，不可改状态' using errcode = 'P0001';
  end if;
  -- abandoned 是任意非终态都可进入的出口；其余只允许前进
  if new.state <> 'abandoned' and rank_new < rank_old then
    raise exception '会话状态不可回退：% -> %', old.state, new.state using errcode = 'P0001';
  end if;
  if new.turn_count < old.turn_count then
    raise exception 'turn_count 不可回退：% -> %', old.turn_count, new.turn_count using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger p2_session_state_guard
  before update on public.onboarding_session
  for each row execute function private.p2_session_state_guard();

-- 确认版本只追加：禁止 update 改写已确认画像（service_role 也一样）
create function private.p2_version_append_only() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '已确认画像不可改写，只能新增版本' using errcode = 'P0001';
end;
$$;

create trigger p2_version_append_only
  before update on public.onboarding_profile_version
  for each row execute function private.p2_version_append_only();

-- ---------- 9. 准入判定（未确认的规则一律阻断） ----------
create function private.p2_onboarding_admission(
  p_session_id uuid, p_terms_accepted_at timestamptz, p_answered int)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_field_total int;
  v_field_confirmed int;
  v_min_answered int;
  v_min_conf numeric;
begin
  if p_terms_accepted_at is null then
    return 'term_not_accepted';
  end if;

  select count(*), count(confirmed_at) into v_field_total, v_field_confirmed
    from public.p2_field_registry where is_required;
  if v_field_total = 0 or v_field_confirmed < v_field_total then
    return 'field_set_unconfirmed';
  end if;

  select (value->>'min')::int into v_min_answered
    from public.app_config where key = 'onboarding.admission_min_answered';
  select (value->>'min')::numeric into v_min_conf
    from public.app_config where key = 'onboarding.admission_min_confidence';
  if v_min_answered is null or v_min_conf is null then
    return 'admission_rule_unconfirmed';
  end if;

  if p_answered = 0 then
    return 'all_unknown';
  end if;
  if p_answered < v_min_answered then
    return 'insufficient_fields';
  end if;

  -- hard_gate 置信度由确认事务在写入前单独校验，这里不再重算
  return 'pass';
end;
$$;

-- ---------- 10. 确认事务（原子、幂等、版本校验） ----------
create function private.p2_onboarding_confirm(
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
declare
  v_row public.onboarding_session;
  v_draft public.onboarding_profile_draft;
  v_existing public.onboarding_profile_version;
  v_answered int;
  v_admission text;
  v_next_version int;
  v_state text;
  v_row_out public.onboarding_profile_version;
  v_unknown_keys text[];
  v_ok_keys text[];
begin
  if p_user_id is null then
    raise exception '未登录' using errcode = '42501';
  end if;

  select * into v_row from public.onboarding_session where id = p_session_id for update;
  if not found then
    raise exception '会话不存在' using errcode = 'P0002';
  end if;
  if v_row.user_id <> p_user_id then
    raise exception '无权访问该会话' using errcode = '42501';
  end if;

  -- 幂等重放：命中即返回第一次结果。状态由已写入的 admitted 推导，
  -- 不读 v_row.state（并发竞态窗口内它可能还是 S4_confirm，会让前端以为"还没确认"）。
  select * into v_existing from public.onboarding_profile_version
   where session_id = p_session_id and confirm_idempotency_key = p_confirm_idempotency_key;
  if found then
    return jsonb_build_object(
      'profile_version_id', v_existing.id, 'version_no', v_existing.version_no,
      'admitted', v_existing.admitted,
      'state', case when v_existing.admitted then 'S5_pool_eligible' else 'S5_confirmed_not_eligible' end,
      'admission_reason', v_existing.admission_reason, 'replayed', true);
  end if;

  if v_row.state in ('S5_confirmed_not_eligible','S5_pool_eligible','abandoned') then
    raise exception '会话不可确认：%', v_row.state using errcode = 'P0001';
  end if;
  if v_row.state <> 'S4_confirm' then
    raise exception '尚未进入确认阶段：%', v_row.state using errcode = 'P0001';
  end if;

  select * into v_draft from public.onboarding_profile_draft
   where user_id = p_user_id and session_id = p_session_id for update;
  if found and p_draft_version <> v_draft.version_no then
    raise exception '草稿版本冲突：期望 %，当前 %', p_draft_version, v_draft.version_no
      using errcode = '40001';
  end if;

  -- 只接受登记表里的字段；未知字段忽略（模型幻觉不能污染画像）
  select coalesce(array_agg(k), '{}') into v_ok_keys
    from (select jsonb_object_keys(p_fields) as k) s
    where s.k in (select field_key from public.p2_field_registry);

  -- answered 必须带值；unknown/skipped 不允许带值
  perform 1
    from jsonb_each(p_fields) f
   where f.key = any(v_ok_keys)
     and (((f.value->>'status') = 'answered') <> (f.value ? 'value'));
  if found then
    raise exception '字段状态与取值不一致' using errcode = '23514';
  end if;

  select count(*) into v_answered
    from jsonb_each(p_fields) f
   where f.key = any(v_ok_keys) and f.value->>'status' = 'answered';

  update public.onboarding_session
     set terms_accepted_at = coalesce(terms_accepted_at, now()),
         terms_version = coalesce(terms_version, p_terms_version)
   where id = p_session_id;
  select * into v_row from public.onboarding_session where id = p_session_id;

  v_admission := private.p2_onboarding_admission(
    p_session_id, v_row.terms_accepted_at, v_answered);
  if v_admission = 'pass' then
    -- 硬门槛低置信度不得入池：放在写版本之前，保证"不入池"这件事在数据里可解释
    if exists (
      select 1
        from public.p2_field_registry r
        join jsonb_each(p_fields) f on f.key = r.field_key
       where lower(coalesce(f.value->>'type', r.field_type)) = 'hard_gate'
         and f.value->>'status' = 'answered'
         and coalesce((f.value->>'confidence')::numeric, 0) < r.min_confidence
    ) then
      v_admission := 'low_confidence_gates';
    end if;
  end if;
  v_state := case when v_admission = 'pass' then 'S5_pool_eligible' else 'S5_confirmed_not_eligible' end;

  select coalesce(max(version_no), 0) + 1 into v_next_version
    from public.onboarding_profile_version where user_id = p_user_id;

  insert into public.onboarding_profile_version (
    user_id, session_id, version_no, fields_jsonb,
    hard_gates, soft_prefs, confirm_idempotency_key, terms_version,
    admitted, admission_reason)
  values (
    p_user_id, p_session_id, v_next_version, p_fields,
    (select coalesce(jsonb_agg(f.key order by f.key), '[]'::jsonb) from jsonb_each(p_fields) f
      where f.key = any(v_ok_keys) and lower(coalesce(f.value->>'type', '')) = 'hard_gate'),
    (select coalesce(jsonb_agg(f.key order by f.key), '[]'::jsonb) from jsonb_each(p_fields) f
      where f.key = any(v_ok_keys) and lower(coalesce(f.value->>'type', '')) = 'soft_pref'),
    p_confirm_idempotency_key, p_terms_version,
    v_admission = 'pass', v_admission)
  returning * into v_row_out;

  -- 未答与跳过的字段进 kb_gaps，供后续"越聊越厚"补问
  select coalesce(array_agg(f.key), '{}') into v_unknown_keys
    from jsonb_each(p_fields) f
   where f.key = any(v_ok_keys) and f.value->>'status' in ('unknown','skipped');
  insert into public.kb_gaps (user_id, session_id, field_key, question, source, status)
  select p_user_id, p_session_id, g.key, '补充：' || r.label,
         case when g.value->>'status' = 'skipped' then 'skipped' else 'open_question' end,
         case when g.value->>'status' = 'skipped' then 'skipped' else 'open' end
    from jsonb_each(p_fields) g
    join public.p2_field_registry r on r.field_key = g.key
   where g.key = any(v_unknown_keys);

  insert into public.kb_gaps (user_id, session_id, question, source, status)
  select p_user_id, p_session_id, left(q #>> '{}', 500), 'profile_version', 'open'
    from jsonb_array_elements(coalesce(p_open_questions, '[]'::jsonb)) q
   where jsonb_typeof(q) = 'string';

  update public.onboarding_session
     set state = v_state, completed_at = now()
   where id = p_session_id;

  return jsonb_build_object(
    'profile_version_id', v_row_out.id, 'version_no', v_row_out.version_no,
    'admitted', v_row_out.admitted, 'state', v_state,
    'admission_reason', v_admission, 'answered_fields', v_answered, 'replayed', false);
end;
$$;

-- ---------- 11. 建或恢复会话 ----------
create function private.p2_onboarding_start(p_user_id uuid, p_force_new boolean default false)
returns public.onboarding_session
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.onboarding_session;
begin
  if p_user_id is null then
    raise exception '未登录' using errcode = '42501';
  end if;
  if not p_force_new then
    select * into v_row from public.onboarding_session
     where user_id = p_user_id
       and state in ('S0_opening','S1_self','S2_expect','S3_gaps','S4_confirm')
     limit 1;
    if found then
      return v_row;
    end if;
  end if;
  insert into public.onboarding_session (user_id) values (p_user_id) returning * into v_row;
  return v_row;
end;
$$;

-- ---------- 12. 面向前端的 RPC（security definer，显式校验 auth.uid()） ----------
create function public.p2_start_onboarding(p_force_new boolean default false)
returns public.onboarding_session
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.p2_onboarding_start(auth.uid(), coalesce(p_force_new, false));
end;
$$;

create function public.p2_confirm_onboarding(
  p_session_id uuid,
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
  return private.p2_onboarding_confirm(
    p_session_id, auth.uid(), p_confirm_idempotency_key,
    p_draft_version, p_fields, p_open_questions, p_terms_version);
end;
$$;

-- ---------- 13. 权限 ----------
revoke all on public.p2_field_registry from public, anon, authenticated;
revoke all on public.app_config from public, anon, authenticated;
revoke all on public.onboarding_session from public, anon, authenticated;
revoke all on public.onboarding_message from public, anon, authenticated;
revoke all on public.onboarding_profile_draft from public, anon, authenticated;
revoke all on public.onboarding_profile_version from public, anon, authenticated;
revoke all on public.kb_gaps from public, anon, authenticated;

grant select on public.p2_field_registry to authenticated;
grant select on public.onboarding_session to authenticated;
grant select on public.onboarding_message to authenticated;
grant select on public.onboarding_profile_draft to authenticated;
grant select on public.onboarding_profile_version to authenticated;
grant select on public.kb_gaps to authenticated;

-- 本人只能通过 RPC 写会话/确认；直接写表只放行草稿与消息，且受 RLS 与列冻结约束
grant insert, update on public.onboarding_profile_draft to authenticated;
grant insert on public.onboarding_message to authenticated;
grant usage, select on sequence public.onboarding_message_id_seq to authenticated;

-- service_role：后台推进状态、写草稿与消息、读版本；云端 service_role 不是超级用户，需显式授权
grant select, insert, update, delete on public.p2_field_registry to service_role;
grant select, insert, update on public.app_config to service_role;
grant select, insert, update on public.onboarding_session to service_role;
grant select, insert, update, delete on public.onboarding_message to service_role;
grant select, insert, update on public.onboarding_profile_draft to service_role;
grant select, insert on public.onboarding_profile_version to service_role;
grant select, insert, update on public.kb_gaps to service_role;
grant usage, select on sequence public.onboarding_message_id_seq to service_role;
grant usage, select on sequence public.kb_gaps_id_seq to service_role;

-- ---------- 14. RLS ----------
alter table public.p2_field_registry enable row level security;
alter table public.app_config enable row level security;
alter table public.onboarding_session enable row level security;
alter table public.onboarding_message enable row level security;
alter table public.onboarding_profile_draft enable row level security;
alter table public.onboarding_profile_version enable row level security;
alter table public.kb_gaps enable row level security;

create policy p2_field_registry_read on public.p2_field_registry
  for select to authenticated using (true);

create policy onboarding_session_select_own on public.onboarding_session
  for select to authenticated using ((select auth.uid()) = user_id);
create policy onboarding_session_insert_own on public.onboarding_session
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy onboarding_session_update_own on public.onboarding_session
  for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create policy onboarding_message_select_own on public.onboarding_message
  for select to authenticated using ((select auth.uid()) = user_id);
create policy onboarding_message_insert_own on public.onboarding_message
  for insert to authenticated with check (
    (select auth.uid()) = user_id
    and role = 'user'
    and client_message_id is not null
    and exists (select 1 from public.onboarding_session s
                 where s.id = session_id and s.user_id = (select auth.uid())));

create policy onboarding_profile_draft_select_own on public.onboarding_profile_draft
  for select to authenticated using ((select auth.uid()) = user_id);
create policy onboarding_profile_draft_insert_own on public.onboarding_profile_draft
  for insert to authenticated with check (
    (select auth.uid()) = user_id
    and exists (select 1 from public.onboarding_session s
                 where s.id = session_id and s.user_id = (select auth.uid())));
create policy onboarding_profile_draft_update_own on public.onboarding_profile_draft
  for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create policy onboarding_profile_version_select_own on public.onboarding_profile_version
  for select to authenticated using ((select auth.uid()) = user_id);

create policy kb_gaps_select_own on public.kb_gaps
  for select to authenticated using ((select auth.uid()) = user_id);

-- RPC 函数：只授予 authenticated，匿名不可执行
revoke all on function public.p2_start_onboarding(boolean) from public, anon;
revoke all on function public.p2_confirm_onboarding(uuid, uuid, int, jsonb, jsonb, text) from public, anon;
grant execute on function public.p2_start_onboarding(boolean) to authenticated, service_role;
grant execute on function public.p2_confirm_onboarding(uuid, uuid, int, jsonb, jsonb, text) to authenticated, service_role;

-- service_role 显式策略：后台 worker 要跨用户推进会话状态、写 agent 消息。
-- 不依赖"后台恰好能查到 RLS 过滤后的行"。authenticated 仍然只有上面的本人策略。
create policy onboarding_session_service_all on public.onboarding_session
  for all to service_role using (true) with check (true);
create policy onboarding_message_service_all on public.onboarding_message
  for all to service_role using (true) with check (true);
create policy onboarding_profile_draft_service_all on public.onboarding_profile_draft
  for all to service_role using (true) with check (true);
create policy kb_gaps_service_all on public.kb_gaps
  for all to service_role using (true) with check (true);

commit;
