-- ============================================================================
-- 007_platform_id.sql
-- 目的：给每个 mvp_app_user 一个人类可读的平台 ID（形如 LP-000123），全局唯一。
--       UUID 太长不好念，运维/客服在电话、工单里用平台 ID 定位用户更快、更不易出错。
--       platform_id 不含任何敏感信息（不派生自 email/手机/生日），可公开。
--
-- 生成方式：前缀 "LP-" + 6 位零填充序号（数字部分来自 sequence，保证并发安全）。
--   - 老用户：按 created_at 升序回填 LP-000001..LP-0000NN。
--   - 新用户：BEFORE INSERT 触发器自动取号（不依赖应用层记得调用，最稳）。
--   - 并发安全：序号来自 nextval('mvp_app_user_platform_seq')，序列取值原子且不受
--     事务回滚影响，多个 ensure_user 并发建行不会撞号。
--
-- 依赖：001_mvp.sql（public.mvp_app_user 已存在）。
-- 幂等：全部语句可重复执行（if not exists / 只回填 null 行 / setval 到当前最大值）。
-- 注意：本文件只是迁移脚本，不在任何在线库执行；由 DBA 在迁移窗口统一执行。
-- ============================================================================
begin;

-- ---------- 1. 列：platform_id（全局唯一；可空，触发器保证新行非空） ----------
alter table public.mvp_app_user add column if not exists platform_id text unique;

-- ---------- 2. 序号序列：platform_id 的数字部分 ----------
-- minvalue 0 是为了让"空表"也能 setval(...,0,true)，从而首个新用户拿到 LP-000001。
create sequence if not exists public.mvp_app_user_platform_seq
  as bigint
  minvalue 0
  start 0;

-- 触发器函数不是 security definer，nextval 以"触发插入的角色"权限执行。
-- mvp_app_user 的插入只可能来自：ensure_user（security definer，属主权限）或 service_role
-- 直插（RLS 已对 anon/authenticated revoke all）。故只额外授予 service_role 序列权限。
grant usage, select, update on sequence public.mvp_app_user_platform_seq to service_role;

-- ---------- 3. 回填老用户：LP- + 6 位零填充，按 created_at 升序 ----------
-- 幂等且防撞号：只回填 platform_id 为 null 的行；序号在当前最大值基础上顺延，
-- 因此即便本脚本重跑、或重跑前已有触发器取号的新行，也不会与既有号冲突。
with numbered as (
  select user_id,
         row_number() over (order by created_at asc, user_id asc) as rn
    from public.mvp_app_user
   where platform_id is null
),
base as (
  select coalesce(max(substr(platform_id, 4)::bigint), 0) as max_n
    from public.mvp_app_user
   where platform_id ~ '^LP-[0-9]{6,}$'
)
update public.mvp_app_user u
   set platform_id = 'LP-' || lpad((n.rn + b.max_n)::text, 6, '0')
  from numbered n, base b
 where u.user_id = n.user_id;

-- 把序列推进到当前最大号：setval(seq, max, true) 后 nextval 返回 max+1，接续回填值。
select setval(
  'public.mvp_app_user_platform_seq',
  greatest(coalesce(
    (select max(substr(platform_id, 4)::bigint)
       from public.mvp_app_user
      where platform_id ~ '^LP-[0-9]{6,}$'), 0), 0),
  true
);

-- ---------- 4. BEFORE INSERT 触发器：新行自动分配（选触发器，不依赖应用层） ----------
create or replace function public.assign_platform_id()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.platform_id is null or btrim(new.platform_id) = '' then
    new.platform_id := 'LP-'
      || lpad(nextval('public.mvp_app_user_platform_seq')::text, 6, '0');
  end if;
  return new;
end;
$$;

drop trigger if exists mvp_app_user_assign_platform_id on public.mvp_app_user;
create trigger mvp_app_user_assign_platform_id
  before insert on public.mvp_app_user
  for each row execute function public.assign_platform_id();

-- 触发器函数无需对触发角色单独授 EXECUTE（PG 触发器执行不校验），但仍收紧默认授权面。
revoke all on function public.assign_platform_id() from public, anon, authenticated;

-- ---------- 5. 让 PostgREST 重新加载 schema 缓存（新列立即可 select） ----------
notify pgrst, 'reload schema';

commit;
