-- P4 匹配报名偏好：是否每周自动进入匹配池
-- ------------------------------------------------------------------
-- 产品决策（2026-12-04）：
--   - 每周一 00:00（北京时间）清空匹配池，愿意被配对的用户重新报名；
--   - 用户可开启「自动每周进入配对池子」，开启后调度器在每周一自动报名；
--   - 新用户默认关闭（auto_weekly = false）。
--
-- 说明：
--   1) 每用户一行；不存在等价于 false；
--   2) 只经 service_role 读写（用户入口在 product API）；
--   3) 可重复执行；不修改任何既有表。
begin;

create table if not exists public.mvp_match_optin_pref (
  user_id uuid primary key references auth.users(id) on delete cascade,
  auto_weekly boolean not null default false,
  updated_at timestamptz not null default now()
);

create index if not exists mvp_match_optin_pref_auto_idx
  on public.mvp_match_optin_pref (user_id) where auto_weekly;

alter table public.mvp_match_optin_pref enable row level security;
revoke all on public.mvp_match_optin_pref from public, anon, authenticated;
grant all on public.mvp_match_optin_pref to service_role;

-- service_role 显式策略（虽然 service_role 具备 bypassrls，仍显式声明，便于审计）
drop policy if exists mvp_match_optin_pref_service_all on public.mvp_match_optin_pref;
create policy mvp_match_optin_pref_service_all on public.mvp_match_optin_pref
  for all to service_role using (true) with check (true);

-- 自检：主键存在
do $$
declare
  v_pk int;
begin
  select count(*) into v_pk
    from pg_constraint
   where conrelid = 'public.mvp_match_optin_pref'::regclass
     and contype = 'p';
  if v_pk <> 1 then
    raise exception 'mvp_match_optin_pref 主键缺失';
  end if;
end $$;

commit;
