-- =============================================================================
-- test_002_admin.sql —— 002_admin.sql 的行为自检（一次性测试库专用）
--
-- 前提：已在**一次性**数据库里执行过 001_profiles.sql（模拟版）与 002_admin.sql。
-- 只会跑在 create database p1_test_002 这类用完即删的库里。
-- 直接执行：psql -f test_002_admin.sql
-- 任何断言失败都会 raise exception 并中断。
--
-- 覆盖：角色属性 / 最小列授权 / 无 DELETE / RLS 已开 / 前台角色 0 权限 /
--       审计表只追加 / 约束与 CHECK 生效 / 单行护栏初始值。
-- =============================================================================

\set ON_ERROR_STOP on
\pset pager off

-- 可重复执行：先清理本脚本自己造的数据（仅测试库；按角色隔离，不会误伤别的数据）。
-- 删除顺序：先消息（引用工单），再工单，再账号（被审计 actor_id 引用时先解引用）。
delete from public.support_ticket_messages
 where ticket_id in (select id from public.support_tickets
                      where subject in ('正常工单', '客服建的工单'));
delete from public.support_tickets
 where subject in ('正常工单', '客服建的工单');
delete from public.ops_audit_log where action = 'test.append';
delete from public.ops_accounts where username in ('t_support', 'T_SUPPORT', 't_ops_actor');
delete from public.model_usage_log where model in ('m-unpriced', 'm-priced');
delete from public.p1_profiles where user_id = '33333333-3333-3333-3333-333333333333';

-- -----------------------------------------------------------------------------
-- 1. 角色属性：nologin、非超级用户、不能建库 / 建角色
-- -----------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole
      from pg_roles where rolname in ('ops_service', 'support_service')
  loop
    if r.rolcanlogin then raise exception '% 不应可登录', r.rolname; end if;
    if r.rolsuper then raise exception '% 不应是超级用户', r.rolname; end if;
    if r.rolcreatedb then raise exception '% 不应可建库', r.rolname; end if;
    if r.rolcreaterole then raise exception '% 不应可建角色', r.rolname; end if;
  end loop;
  if (select count(*) from pg_roles where rolname in ('ops_service', 'support_service')) <> 2 then
    raise exception '角色未创建';
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- 2. 六张新表全部存在且已开 RLS
-- -----------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['ops_accounts', 'ops_audit_log', 'support_tickets',
                           'support_ticket_messages', 'model_usage_log', 'admin_guardrails']
  loop
    if to_regclass('public.' || t) is null then
      raise exception '表 public.% 不存在', t;
    end if;
    if not (select relrowsecurity from pg_class where oid = ('public.' || t)::regclass) then
      raise exception '表 public.% 未开启 RLS', t;
    end if;
  end loop;
end
$$;

-- -----------------------------------------------------------------------------
-- 3. 无任何指向真实用户 PII 的外键（只允许 user_id → auth.users）
-- -----------------------------------------------------------------------------
do $$
declare
  fk record;
begin
  for fk in
    -- 用 OID 比较，避免 regclass::text 的引号干扰字符串白名单匹配。
    select c.conrelid::regclass::text as tbl,
           a.attname as col,
           c.confrelid as ref_oid,
           c.confrelid = 'auth.users'::regclass         as ref_auth_users,
           c.confrelid = 'public.ops_accounts'::regclass as ref_ops_accounts,
           c.confrelid = 'public.support_tickets'::regclass as ref_support_tickets
      from pg_constraint c
      join unnest(c.conkey) k(attnum) on true
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
     where c.contype = 'f'
       and c.conrelid in ('public.ops_accounts'::regclass, 'public.ops_audit_log'::regclass,
                          'public.support_tickets'::regclass, 'public.support_ticket_messages'::regclass,
                          'public.model_usage_log'::regclass, 'public.admin_guardrails'::regclass)
  loop
    if fk.ref_auth_users and fk.col <> 'user_id' then
      raise exception '% 以外键列 % 指向 auth.users，只允许 user_id', fk.tbl, fk.col;
    end if;
    if not (fk.ref_auth_users or fk.ref_ops_accounts or fk.ref_support_tickets) then
      raise exception '% 出现不允许的外键指向 %', fk.tbl, fk.ref_oid::regclass;
    end if;
  end loop;
end
$$;

-- -----------------------------------------------------------------------------
-- 4. 权限矩阵：表级与列级逐项断言
-- -----------------------------------------------------------------------------
do $$
declare
  -- (角色, 表, 表级权限, 期望值)
  cases text[][] := array[
    ['ops_service',     'ops_accounts',            'SELECT',    't'],
    ['ops_service',     'ops_accounts',            'INSERT',    't'],
    ['ops_service',     'ops_accounts',            'UPDATE',    't'],
    ['ops_service',     'ops_accounts',            'DELETE',    'f'],
    ['ops_service',     'ops_audit_log',           'SELECT',    't'],
    ['ops_service',     'ops_audit_log',           'INSERT',    't'],
    ['ops_service',     'ops_audit_log',           'UPDATE',    'f'],
    ['ops_service',     'ops_audit_log',           'DELETE',    'f'],
    ['ops_service',     'model_usage_log',         'SELECT',    't'],
    ['ops_service',     'model_usage_log',         'INSERT',    'f'],
    ['ops_service',     'model_usage_log',         'UPDATE',    'f'],
    ['ops_service',     'model_usage_log',         'DELETE',    'f'],
    ['ops_service',     'admin_guardrails',        'SELECT',    't'],
    ['ops_service',     'admin_guardrails',        'UPDATE',    'f'],
    ['ops_service',     'admin_guardrails',        'DELETE',    'f'],
    ['ops_service',     'support_tickets',         'SELECT',    'f'],
    ['ops_service',     'p1_profiles',             'SELECT',    'f'],
    ['support_service', 'support_tickets',         'SELECT',    't'],
    ['support_service', 'support_tickets',         'INSERT',    't'],
    ['support_service', 'support_tickets',         'UPDATE',    't'],
    ['support_service', 'support_tickets',         'DELETE',    'f'],
    ['support_service', 'support_ticket_messages', 'SELECT',    't'],
    ['support_service', 'support_ticket_messages', 'INSERT',    't'],
    ['support_service', 'support_ticket_messages', 'UPDATE',    't'],
    ['support_service', 'support_ticket_messages', 'DELETE',    'f'],
    ['support_service', 'ops_audit_log',           'SELECT',    'f'],
    ['support_service', 'ops_audit_log',           'INSERT',    'f'],
    ['support_service', 'model_usage_log',         'SELECT',    'f'],
    ['support_service', 'admin_guardrails',        'SELECT',    'f'],
    ['service_role',    'ops_accounts',            'SELECT',    'f'],
    ['service_role',    'ops_audit_log',           'SELECT',    'f'],
    ['service_role',    'support_tickets',         'SELECT',    'f'],
    ['service_role',    'p1_profiles',             'SELECT',    'f'],
    ['anon',            'support_tickets',         'SELECT',    'f'],
    ['authenticated',   'support_tickets',         'SELECT',    'f'],
    ['authenticated',   'support_ticket_messages', 'SELECT',    'f'],
    ['authenticated',   'ops_accounts',            'SELECT',    'f'],
    ['authenticated',   'model_usage_log',         'SELECT',    'f'],
    ['authenticated',   'admin_guardrails',        'SELECT',    'f']
  ];
  c text[];
  actual boolean;
begin
  foreach c slice 1 in array cases
  loop
    actual := has_table_privilege(c[1], 'public.' || c[2], c[3]);
    if actual <> (c[4] = 't') then
      raise exception '授权不符：% 对 public.% 的 % 期望 %，实际 %',
        c[1], c[2], c[3], c[4], actual;
    end if;
  end loop;
end
$$;

-- support_service 对 p1_profiles：只有 user_id / updated_at 两列可读。
do $$
begin
  if not has_column_privilege('support_service', 'public.p1_profiles', 'user_id', 'SELECT') then
    raise exception 'support_service 应能读 p1_profiles.user_id';
  end if;
  if not has_column_privilege('support_service', 'public.p1_profiles', 'updated_at', 'SELECT') then
    raise exception 'support_service 应能读 p1_profiles.updated_at';
  end if;
  if has_column_privilege('support_service', 'public.p1_profiles', 'intro', 'SELECT') then
    raise exception 'support_service 不应能读 p1_profiles.intro';
  end if;
  if has_column_privilege('support_service', 'public.p1_profiles', 'expect', 'SELECT') then
    raise exception 'support_service 不应能读 p1_profiles.expect';
  end if;
  if has_column_privilege('support_service', 'public.p1_profiles', 'intro', 'UPDATE') then
    raise exception 'support_service 不应能写 p1_profiles.intro';
  end if;
  -- 序列：support_service 不需要任何序列权限
  if has_sequence_privilege('support_service', 'public.ops_audit_log_id_seq', 'USAGE') then
    raise exception 'support_service 不应有审计序列权限';
  end if;
  if has_sequence_privilege('ops_service', 'public.ops_audit_log_id_seq', 'USAGE') is false then
    raise exception 'ops_service 需要审计序列 USAGE';
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- 5. p1_profiles 既有策略未被改动：原有 3 条仍在，加上本脚本新增的 1 条 = 4 条
--    原有三条的角色必须仍然只面向 authenticated。
-- -----------------------------------------------------------------------------
do $$
begin
  if (select count(*) from pg_policies
       where schemaname = 'public' and tablename = 'p1_profiles'
         and roles = '{authenticated}') <> 3 then
    raise exception 'p1_profiles 原有的三条 authenticated 策略被改动';
  end if;
  if not exists (select 1 from pg_policies
                  where schemaname = 'public' and tablename = 'p1_profiles'
                    and policyname = 'p1_profiles_support_select'
                    and roles = '{support_service}') then
    raise exception '缺少 p1_profiles_support_select 策略';
  end if;
end
$$;

-- 5b. 行可见性：support_service 能看到 p1_profiles 的行（有策略）
--     列可见性：但只能取 user_id / updated_at（见第 3 节列权限断言）
--     两者缺一都会出错：缺策略 → 静默返回 0 行；缺列权限 → 取 intro 报错。
insert into auth.users (id, email)
values ('33333333-3333-3333-3333-333333333333', 'probe@example.test')
on conflict (id) do nothing;

insert into public.p1_profiles (user_id, intro, expect)
values ('33333333-3333-3333-3333-333333333333', '私有草稿', '私有期望')
on conflict (user_id) do update set intro = excluded.intro, expect = excluded.expect;

set role support_service;
do $$
begin
  -- 断言「能看到本探测行」，而不是「只有 1 行」：测试库可能还有其它遗留行。
  if (select count(*) from (select user_id, updated_at from public.p1_profiles) s
       where user_id = '33333333-3333-3333-3333-333333333333') <> 1 then
    raise exception 'support_service 看不到 p1_profiles 探测行（RLS 行策略缺失？）';
  end if;
end
$$;
reset role;

-- -----------------------------------------------------------------------------
-- 6. 单行护栏：初始行存在、budget_enforced = false
-- -----------------------------------------------------------------------------
do $$
begin
  if (select budget_enforced from public.admin_guardrails where id = 1) is not false then
    raise exception 'admin_guardrails 初始 budget_enforced 应为 false';
  end if;
  begin
    insert into public.admin_guardrails (id) values (2);
    raise exception 'admin_guardrails 允许了第二行';
  exception when check_violation then null;
  end;
end
$$;

-- -----------------------------------------------------------------------------
-- 7. 约束生效：CHECK 逐个验证（以所有者身份，验证约束本身而非权限）
-- -----------------------------------------------------------------------------
insert into public.ops_accounts (username, role, password_hash)
values ('t_support', 'support', 'scrypt$16384$8$1$c2FsdA==$aGFzaA==')
on conflict do nothing;

do $$
declare
  tk uuid;
begin
  -- 用户名大小写不敏感唯一
  begin
    insert into public.ops_accounts (username, role, password_hash)
    values ('T_SUPPORT', 'support', 'scrypt$16384$8$1$c2FsdA==$aGFzaA==');
    raise exception '用户名大小写重复被允许';
  exception when unique_violation then null;
  end;
  -- 非法角色
  begin
    insert into public.ops_accounts (username, role, password_hash)
    values ('t_bad', 'root', 'scrypt$1$1$1$a$a');
    raise exception '非法角色被允许';
  exception when check_violation then null;
  end;
  -- 非 scrypt 哈希
  begin
    insert into public.ops_accounts (username, role, password_hash)
    values ('t_plain', 'support', 'plaintext-password');
    raise exception '非 scrypt 哈希被允许';
  exception when check_violation then null;
  end;

  -- 工单：priority 越界
  begin
    insert into public.support_tickets (subject, priority) values ('x', 4);
    raise exception 'priority 越界被允许';
  exception when check_violation then null;
  end;
  -- 工单：closed 但没有 closed_at
  begin
    insert into public.support_tickets (subject, status) values ('x', 'closed');
    raise exception 'closed 缺 closed_at 被允许';
  exception when check_violation then null;
  end;
  -- 工单：非 closed 却带 closed_at
  begin
    insert into public.support_tickets (subject, status, closed_at) values ('x', 'open', now());
    raise exception 'open 带 closed_at 被允许';
  exception when check_violation then null;
  end;

  -- 正常工单 + 消息
  insert into public.support_tickets (subject, status, closed_at)
  values ('正常工单', 'closed', now()) returning id into tk;

  -- 消息：超长
  begin
    insert into public.support_ticket_messages (ticket_id, author_type, author_id, body)
    values (tk, 'staff', gen_random_uuid(), repeat('x', 5001));
    raise exception '超长 body 被允许';
  exception when check_violation then null;
  end;
  -- 消息：非 system 却 author_id 为空
  begin
    insert into public.support_ticket_messages (ticket_id, author_type, body)
    values (tk, 'staff', 'ok');
    raise exception 'staff 缺 author_id 被允许';
  exception when check_violation then null;
  end;

  -- 用量：total != prompt + completion
  begin
    insert into public.model_usage_log (purpose, model, prompt_tokens, completion_tokens, total_tokens)
    values ('dialogue', 'm', 10, 5, 99);
    raise exception 'total_tokens 不自洽被允许';
  exception when check_violation then null;
  end;
  -- 用量：负数 token
  begin
    insert into public.model_usage_log (purpose, model, prompt_tokens, completion_tokens, total_tokens)
    values ('dialogue', 'm', -1, 1, 0);
    raise exception '负数 token 被允许';
  exception when check_violation then null;
  end;
  -- 用量：cny 可为 null（未核价），也可为正数
  insert into public.model_usage_log (purpose, model, prompt_tokens, completion_tokens, total_tokens, cny)
  values ('dialogue', 'm-unpriced', 10, 5, 15, null);
  insert into public.model_usage_log (purpose, model, prompt_tokens, completion_tokens, total_tokens, cny)
  values ('extract', 'm-priced', 10, 5, 15, 0.000123);

  -- 审计：result 只能是 ok / denied / error
  begin
    insert into public.ops_audit_log (action, result) values ('x', 'maybe');
    raise exception '非法 result 被允许';
  exception when check_violation then null;
  end;
end
$$;

-- -----------------------------------------------------------------------------
-- 8. 以 ops_service 身份实测：能写 ops_accounts / 能写审计 / 不能改审计 / 不能删
-- -----------------------------------------------------------------------------
set role ops_service;
do $$
begin
  insert into public.ops_accounts (username, role, password_hash)
  values ('t_ops_actor', 'ops', 'scrypt$16384$8$1$c2FsdA==$aGFzaA==');
  insert into public.ops_audit_log (action, result) values ('test.append', 'ok');
  if (select count(*) from public.model_usage_log) < 1 then raise exception 'ops_service 读不到用量'; end if;
  if (select count(*) from public.admin_guardrails where not budget_enforced) <> 1 then
    raise exception 'ops_service 读到护栏异常';
  end if;
  begin update public.ops_audit_log set action = 'tampered'; raise exception 'ops_service 能改审计';
  exception when insufficient_privilege then null; end;
  begin delete from public.ops_audit_log; raise exception 'ops_service 能删审计';
  exception when insufficient_privilege then null; end;
  begin delete from public.ops_accounts; raise exception 'ops_service 能删账号';
  exception when insufficient_privilege then null; end;
  begin update public.admin_guardrails set budget_enforced = true; raise exception 'ops_service 能改预算护栏';
  exception when insufficient_privilege then null; end;
  begin insert into public.model_usage_log (purpose, model) values ('x', 'y'); raise exception 'ops_service 能写用量';
  exception when insufficient_privilege then null; end;
end
$$;
reset role;

-- -----------------------------------------------------------------------------
-- 9. 以 support_service 身份实测：能读写工单 / 读不到 intro / expect / 无 DELETE
-- -----------------------------------------------------------------------------
set role support_service;
do $$
declare
  tk uuid;
  staff_id uuid;
begin
  insert into public.support_tickets (subject, category) values ('客服建的工单', 'account') returning id into tk;
  -- support_service 读不到 ops_accounts.id，只能校验 username 存在。
  if (select count(*) from public.ops_accounts where username = 't_support') <> 1 then
    raise exception 'support_service 读不到 ops_accounts.username';
  end if;
  -- staff 消息：author_id 任意 UUID 均可写入（该列按设计不加 FK，user/staff 双语义）。
  staff_id := '11111111-1111-1111-1111-111111111111';
  insert into public.support_ticket_messages (ticket_id, author_type, author_id, body, is_internal)
  values (tk, 'staff', staff_id, '内部备注', true)
  returning id into staff_id;
  if staff_id is null then raise exception 'staff 消息写入失败'; end if;
  update public.support_tickets set status = 'pending' where id = tk;

  -- 能读 p1_profiles 的两列
  if (select count(*) from (select user_id, updated_at from public.p1_profiles) s) is null then
    raise exception 'support_service 读不到 p1_profiles 两列';
  end if;

  -- 读不到 intro / expect
  begin
    perform intro from public.p1_profiles;
    raise exception 'support_service 能读 p1_profiles.intro';
  exception when insufficient_privilege then null; end;
  begin
    perform expect from public.p1_profiles;
    raise exception 'support_service 能读 p1_profiles.expect';
  exception when insufficient_privilege then null; end;
  begin
    perform * from public.p1_profiles;
    raise exception 'support_service 能用 * 读到 p1_profiles 全部列';
  exception when insufficient_privilege then null; end;

  -- ops_accounts：读不到 id、也读不到 password_hash
  begin
    perform id from public.ops_accounts;
    raise exception 'support_service 能读 ops_accounts.id';
  exception when insufficient_privilege then null; end;
  begin
    perform password_hash from public.ops_accounts;
    raise exception 'support_service 能读 ops_accounts.password_hash';
  exception when insufficient_privilege then null; end;

  begin delete from public.support_tickets; raise exception 'support_service 能删工单';
  exception when insufficient_privilege then null; end;
  begin delete from public.support_ticket_messages; raise exception 'support_service 能删消息';
  exception when insufficient_privilege then null; end;
  begin perform count(*) from public.ops_audit_log; raise exception 'support_service 能读审计';
  exception when insufficient_privilege then null; end;
  begin perform count(*) from public.model_usage_log; raise exception 'support_service 能读用量';
  exception when insufficient_privilege then null; end;
end
$$;
reset role;

-- -----------------------------------------------------------------------------
-- 10. 前台角色经 RLS 被拦：authenticated 即使被意外授权也读不到（默认拒绝）
-- -----------------------------------------------------------------------------
set role authenticated;
do $$
begin
  begin perform count(*) from public.support_tickets; raise exception 'authenticated 能读工单';
  exception when insufficient_privilege then null; end;
  begin perform count(*) from public.ops_audit_log; raise exception 'authenticated 能读审计';
  exception when insufficient_privilege then null; end;
end
$$;
reset role;

select 'PASS: 002_admin.sql 行为自检全部通过' as result;
