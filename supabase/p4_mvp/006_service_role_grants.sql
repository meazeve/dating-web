-- ============================================================================
-- 006_service_role_grants.sql
-- 目的：
--   1) 给 service_role 授予 public schema 下全部表/序列/函数的权限。
--      PostgREST 服务端（backend/repositories/supabase）使用 service_role；
--      RLS 策略对 service_role 不生效，但表级 GRANT 必须先有，否则报 42501
--      "permission denied for table ..."。
--   2) 新用户注册（auth.users 插入）时自动补一条 p1_profiles，
--      避免"登录成功但 /api/me 或资料页 403/空"。
-- 可重复执行（幂等）。
-- ============================================================================

-- ---------- 1. service_role 权限 ----------
grant usage on schema public to service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;
grant all privileges on all functions in schema public to service_role;

-- 以后新建的表/序列/函数也自动授权
alter default privileges in schema public grant all privileges on tables to service_role;
alter default privileges in schema public grant all privileges on sequences to service_role;
alter default privileges in schema public grant all privileges on functions to service_role;

-- ---------- 2. 注册即建档 ----------
create schema if not exists private;

create or replace function private.p1_handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.p1_profiles (user_id, display_name, intro, expect, onboarding_completed)
  values (
    new.id,
    left(coalesce(nullif(split_part(coalesce(new.email, ''), '@', 1), ''), '新用户'), 40),
    '',
    '',
    false
  )
  on conflict (user_id) do nothing;
  return new;
end;
$$;

revoke all on function private.p1_handle_new_user() from public;

drop trigger if exists p1_on_auth_user_created on auth.users;
create trigger p1_on_auth_user_created
  after insert on auth.users
  for each row execute function private.p1_handle_new_user();

-- 回填：已注册但还没有资料的账号
insert into public.p1_profiles (user_id, display_name, onboarding_completed)
select u.id,
       left(coalesce(nullif(split_part(coalesce(u.email, ''), '@', 1), ''), '新用户'), 40),
       false
from auth.users u
on conflict (user_id) do nothing;

notify pgrst;
