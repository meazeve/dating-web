-- P4 匹配窗口：活跃匹配池 opt-in
-- ------------------------------------------------------------------
-- 产品决策（2026-12-04）：只有本周主动点击「开始匹配」的用户才进入候选池。
-- 依据：北极星文档《项目任务与目标.md》§4.1 L0 活跃匹配池。
--
-- 说明：
--   1) 按 ISO 周（周一 UTC 的 YYYY-MM-DD）隔离，不覆盖历史周；
--   2) 同一用户同一周重复提交幂等（主键冲突由服务端 on conflict 处理）；
--   3) 只经 service_role 读写（用户入口在 product API，不经 PostgREST 直连）；
--   4) 可重复执行；不修改任何既有表。
begin;

create table if not exists public.mvp_match_optin (
  user_id uuid not null references auth.users(id) on delete cascade,
  week_key text not null check (week_key ~ '^\d{4}-\d{2}-\d{2}$'),
  opted_in_at timestamptz not null default now(),
  primary key (user_id, week_key)
);

create index if not exists mvp_match_optin_week_idx
  on public.mvp_match_optin (week_key);

alter table public.mvp_match_optin enable row level security;
revoke all on public.mvp_match_optin from public, anon, authenticated;
grant all on public.mvp_match_optin to service_role;

-- service_role 显式策略（虽然 service_role 具备 bypassrls，仍显式声明，便于审计）
drop policy if exists mvp_match_optin_service_all on public.mvp_match_optin;
create policy mvp_match_optin_service_all on public.mvp_match_optin
  for all to service_role using (true) with check (true);

-- 自检：表存在且主键正确
do $$
declare
  v_pk int;
begin
  select count(*) into v_pk
    from pg_constraint
   where conrelid = 'public.mvp_match_optin'::regclass
     and contype = 'p';
  if v_pk <> 1 then
    raise exception 'mvp_match_optin 主键缺失';
  end if;
end $$;

commit;
