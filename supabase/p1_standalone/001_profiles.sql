-- 独立 P1 新库脚本：不要与旧 0001_init.sql 一起执行。
-- 测试项目先验收，禁止直接用于已有数据的实例。
begin;
create table public.p1_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  intro text not null default '' check (char_length(intro) <= 2000),
  expect text not null default '' check (char_length(expect) <= 2000),
  updated_at timestamptz not null default now()
);
alter table public.p1_profiles enable row level security;
revoke all on public.p1_profiles from public, anon, authenticated;
grant select, insert, update on public.p1_profiles to authenticated;
create policy p1_profiles_select_own on public.p1_profiles for select to authenticated
  using ((select auth.uid()) = user_id);
create policy p1_profiles_insert_own on public.p1_profiles for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy p1_profiles_update_own on public.p1_profiles for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
commit;
