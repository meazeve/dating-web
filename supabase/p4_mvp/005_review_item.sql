-- P4 复核队列占位：人工复核项（mvp_review_item）
-- ------------------------------------------------------------------
-- 目的：把「需要人看一眼」的事件集中成一张队列表（决策辅助高敏推断 /
-- 内容审核 / 举报），只做收集 + 人审，不自动封禁、不改匹配状态。
--
-- 说明：
--   1) 幂等写入靠 dedupe_key 唯一约束（服务端重复投递返回既有行）；
--   2) 枚举值与 backend/core/constants.cjs 的 REVIEW_ITEM_* 逐字一致；
--   3) 只经 service_role 读写（用户入口在 product API，不经 PostgREST 直连）；
--   4) 可重复执行；不修改任何既有表。
begin;

create table if not exists public.mvp_review_item (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('decision_support', 'moderation', 'report')),
  source_id text null check (source_id is null or char_length(source_id) <= 200),
  subject_user_id uuid not null references auth.users(id) on delete cascade,
  match_id uuid null references public.mvp_match(id) on delete set null,
  severity text not null default 'medium' check (severity in ('low', 'medium', 'high')),
  summary text not null check (char_length(summary) between 1 and 500),
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'reviewed', 'dismissed', 'escalated')),
  decision text null check (decision is null or decision in ('review', 'dismiss', 'escalate')),
  decision_reason text null check (decision_reason is null or char_length(decision_reason) <= 500),
  decided_by uuid null references auth.users(id) on delete set null,
  decided_at timestamptz null,
  dedupe_key text not null unique check (char_length(dedupe_key) between 1 and 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists mvp_review_item_status_created_idx
  on public.mvp_review_item (status, created_at);

create index if not exists mvp_review_item_source_status_idx
  on public.mvp_review_item (source, status);

create index if not exists mvp_review_item_subject_idx
  on public.mvp_review_item (subject_user_id);

alter table public.mvp_review_item enable row level security;
revoke all on public.mvp_review_item from public, anon, authenticated;
grant all on public.mvp_review_item to service_role;

-- service_role 显式策略（虽然 service_role 具备 bypassrls，仍显式声明，便于审计）
drop policy if exists mvp_review_item_service_all on public.mvp_review_item;
create policy mvp_review_item_service_all on public.mvp_review_item
  for all to service_role using (true) with check (true);

-- updated_at 维护：复用 001_mvp.sql 的 public.p4_touch_updated_at()
drop trigger if exists mvp_review_item_touch on public.mvp_review_item;
create trigger mvp_review_item_touch
  before update on public.mvp_review_item
  for each row execute function public.p4_touch_updated_at();

-- 自检：主键、dedupe 唯一约束与更新触发器都存在
do $$
declare
  v_pk int;
  v_dedupe int;
  v_trigger int;
begin
  select count(*) into v_pk
    from pg_constraint
   where conrelid = 'public.mvp_review_item'::regclass
     and contype = 'p';
  if v_pk <> 1 then
    raise exception 'mvp_review_item 主键缺失';
  end if;

  select count(*) into v_dedupe
    from pg_constraint
   where conrelid = 'public.mvp_review_item'::regclass
     and contype = 'u';
  if v_dedupe < 1 then
    raise exception 'mvp_review_item dedupe_key 唯一约束缺失';
  end if;

  select count(*) into v_trigger
    from pg_trigger
   where tgrelid = 'public.mvp_review_item'::regclass
     and tgname = 'mvp_review_item_touch'
     and not tgisinternal;
  if v_trigger <> 1 then
    raise exception 'mvp_review_item 更新时间触发器缺失';
  end if;
end $$;

commit;
