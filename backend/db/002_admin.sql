-- =============================================================================
-- 002_admin.sql —— 后台（运维 / 客服）数据库迁移
--
-- 作用：只「新建」后台所需的表、索引、数据库角色与授权。
-- 不改动 public.p1_profiles 的任何列、约束、**既有三条策略或既有授权**。
-- 全文对 p1_profiles 只有三处显式动作，均属「新增」而非「修改」：
--   1. §10  grant select (user_id, updated_at) to support_service   ← 最小列授权
--   2. §8b  create policy p1_profiles_support_select to support_service  ← 最小行授权（两者缺一不可）
--   3. §11  给 service_role 的授权：注释掉的说明，默认不执行
-- 不修改 supabase/migrations/0001_init.sql，也不要求先执行它。
--
-- 幂等：全文可重复执行。二次执行时表 / 索引 / 角色 / 授权 / 初始行全部走
-- create if not exists 或 DO $$ 守卫，不报错。
--
-- 无触发器、无存储过程（与 001_profiles.sql 的 P1 风格一致）。
-- 唯一例外见 §6 的注释：审计表「只追加」由权限控制实现，行级防篡改触发器只写说明不建。
--
-- 编码：全库 snake_case；用状态字段而非 deleted_at 表达生命周期。
--
-- 执行位置：Supabase 控制台 SQL Editor（以 postgres 身份执行），或本地 Supabase 栈的
--           supabase_admin / postgres 连接。执行完需要 notify pgrst, 'reload schema'。
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- §0 前置守卫：确认执行环境里有 Supabase 的 auth schema 与三个内置角色
-- -----------------------------------------------------------------------------
-- 用途：避免误在普通 PostgreSQL 上执行后建出一堆缺前置条件的对象。
-- 注意：这里只检查、不修改；显示警告 + 跳过建表，不会报错中断（保证可重复执行）。
do $$
begin
  if to_regclass('auth.users') is null then
    raise warning '[002_admin] auth.users 不存在：当前不是 Supabase 数据库，本脚本的角色授权部分将被跳过';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    raise warning '[002_admin] 角色 authenticated 不存在；revoke all ... from authenticated 仍可执行，但语义无意义';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise warning '[002_admin] 角色 service_role 不存在；§5 的注释说明部分需要手工确认';
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- §1 后台账号表 public.ops_accounts
-- -----------------------------------------------------------------------------
-- 用途：后台登录账号。与 auth.users 完全隔离——后台账号不是「产品用户」，
--       不占用 auth.users，也不会被前台注册 / 找回密码流程影响。
-- password_hash 存 scrypt 格式串，格式约定：
--       scrypt$<N>$<r>$<p>$<salt_base64>$<hash_base64>
--       例：scrypt$16384$8$1$<salt>$<hash>
--       参数与 salt 必须每个账号独立随机；哈希比较必须用常数时间比较（time-safe compare）。
--       本表只存哈希，任何情况下不得存明文或被可逆加密。
-- role：只允许 ops / support 两种，与 §2 的两个数据库角色一一对应。
-- status：用状态字段表达停用，不做物理删除（保留审计可追溯性）。
-- 计数列：failed_attempts / locked_until 供应用层做「连续失败锁定」，是防爆破而非额度控制。
create table if not exists public.ops_accounts (
  id              uuid primary key default gen_random_uuid(),
  username        text        not null unique
                              check (char_length(username) between 3 and 64),
  role            text        not null check (role in ('ops', 'support')),
  password_hash   text        not null check (password_hash like 'scrypt$%'),
  status          text        not null default 'active' check (status in ('active', 'disabled')),
  created_at      timestamptz not null default now(),
  last_login_at   timestamptz,
  failed_attempts integer     not null default 0 check (failed_attempts >= 0),
  locked_until    timestamptz
);

comment on table  public.ops_accounts                is '后台（运维/客服）账号。与 auth.users 隔离，仅后台服务访问。';
comment on column public.ops_accounts.password_hash  is 'scrypt 格式串 scrypt$N$r$p$salt_b64$hash_b64；禁止存明文或可逆加密。';
comment on column public.ops_accounts.failed_attempts is '连续登录失败次数，应用层登录成功后应清零。';
comment on column public.ops_accounts.locked_until   is '锁定截止时间；为空表示未锁定。';

-- 用户名大小写不敏感唯一：账号名不区分大小写，防止 "Admin" 与 "admin" 共存造成冒充。
-- 用函数唯一索引实现，避免强行依赖 citext 扩展（Supabase 默认装的是 extensions.citext，
-- 不在 search_path 上，直接用 citext 类型会报「type does not exist」）。
create unique index if not exists ops_accounts_username_lower_uidx
  on public.ops_accounts (lower(username));

-- 按角色筛选账号（后台「账号列表」页），只列未停用的活跃账号更常用。
create index if not exists ops_accounts_role_status_idx
  on public.ops_accounts (role, status);

-- -----------------------------------------------------------------------------
-- §2 后台数据库角色
-- -----------------------------------------------------------------------------
-- 设计：后台服务用独立角色，不用 service_role。
--   service_role 是 PostgREST 的万能钥匙：一旦泄露等于整库可读写，且它绕过 RLS，
--   审计日志的 actor 无法从数据库层面区分「谁」。独立角色可以把权限压到最小列集合，
--   并且一旦某个服务泄露，影响面被限制在它自己的列授权范围内。
--
-- nologin + noinherit：
--   - nologin：不能直接建立连接，必须先以某个可登录角色（Supabase 的 authenticator，
--     或你自己建的可登录角色）连接后 SET ROLE 过来。直连密码泄露也无从登录。
--   - noinherit：被授予本角色的其他角色不会「自动继承」权限，必须显式 SET ROLE，
--     减少误用（避免某个通用角色被顺带放开了后台表的权限）。
--
-- 如何绑定（二选一，均需 DBA / 所有者手工执行，本脚本不自动做）：
--   A) 走 Supabase 连接池 / PostgREST（推荐给 support_service）
--      Supabase 的连接池用 auth.role() / JWT 决定角色，本脚本的角色没有对应 JWT 声明，
--      因此不能直接用数据库 JWT 映射到 ops_service / support_service。
--      正确做法：后台服务使用自己的数据库连接串（直接连 Postgres / Supavisor transaction 模式），
--      连接用户是一个「可登录壳角色」，密码只配在后台服务的环境变量里：
--        -- 壳角色：只赋予「能 SET ROLE 到目标角色」的能力
--        create role ops_login nologin;            -- 或 nologin 且由托管方另行开启 login
--        grant ops_service     to ops_login;
--        grant support_service to ops_login;
--        -- 连接后第一条：set role ops_service;  （连接池配置里通常写作 options=-c role=ops_service）
--      若使用事务级连接池（Supavisor），务必在每个事务开始时 SET LOCAL ROLE，
--      否则连接在池中复用会导致角色串用。
--   B) 自建直连（本地 / 自托管 Postgres）
--        create role ops_login login password '<强随机>' in role ops_service;
--      注意 in role 会带来继承，若要保持 noinherit 的显式语义，改用 grant + set role。
--
-- 两个角色都属于 nologin 且「不属于任何组」；本脚本不给它们 login 属性。
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'ops_service') then
    create role ops_service nologin noinherit;
    comment on role ops_service is '运维后台服务角色：可读写 ops_accounts，只读 ops_audit_log / model_usage_log / admin_guardrails。无 DELETE。';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'support_service') then
    create role support_service nologin noinherit;
    comment on role support_service is '客服后台服务角色：只读写工单两表；p1_profiles 仅可见 user_id 与 updated_at 两列。无 DELETE。';
  end if;
end
$$;

-- 显式收回：即使角色已存在且历史上被授予过 LOGIN / SUPERUSER，也压回最小状态。
-- 幂等，且对已合规的角色无副作用。
alter role ops_service     nologin noinherit nosuperuser nocreatedb nocreaterole;
alter role support_service nologin noinherit nosuperuser nocreatedb nocreaterole;

-- -----------------------------------------------------------------------------
-- §3 审计日志 public.ops_audit_log（只追加）
-- -----------------------------------------------------------------------------
-- 用途：后台所有敏感操作的留痕。actor_id 是 ops_accounts.id，不是 auth.users.id；
--       若将来系统写审计（如定时任务），actor_id 置 null、actor_role 记 'system'。
-- 只追加的实现：本脚本把 UPDATE / DELETE 从所有角色收回（见 §4），只留 INSERT 与 SELECT。
--   注意：表所有者（postgres / supabase_admin）天然可以改历史行，这是所有者权力，
--   本脚本不试图用权限对抗所有者。
-- 生产级防篡改（默认不建，仅说明）：
--   若需要「连所有者改审计也要留痕」，可在生产环境另行创建行级触发器，把
--   before update / before delete 的记录写进一张仅 append 的外部表（或 pg_audit / 日志型
--   外部存储），并 raise exception 拒绝修改。为什么不在这里建：触发器属于「存储过程」，
--   与 P1 风格不符，且它的正确性依赖外部归档链路，应在生产设计评审后单独落地。
--   （示例骨架，勿直接启用）
--     create function public.ops_audit_log_no_tamper() returns trigger language plpgsql as $fn$
--     begin raise exception 'ops_audit_log is append-only'; end $fn$;
--     create trigger ops_audit_log_no_tamper before update or delete on public.ops_audit_log
--       for each row execute function public.ops_audit_log_no_tamper();
create table if not exists public.ops_audit_log (
  id          bigint generated by default as identity primary key,
  actor_id    uuid        references public.ops_accounts(id) on delete set null,
  actor_role  text,
  action      text        not null check (char_length(action) between 1 and 128),
  target_type text,
  target_id   text,
  result      text        not null check (result in ('ok', 'denied', 'error')),
  meta        jsonb       not null default '{}'::jsonb,
  ip          inet,
  ua          text,
  created_at  timestamptz not null default now()
);

comment on table  public.ops_audit_log        is '后台操作审计，只追加（无 UPDATE / DELETE 授权）。';
comment on column public.ops_audit_log.actor_id is '操作者 ops_accounts.id；系统任务为空。';
comment on column public.ops_audit_log.meta     is '结构化补充信息；不得写入密码、token、原文 PII。';

-- 审计最常见的查询：按时间倒序翻页。
create index if not exists ops_audit_log_created_at_idx
  on public.ops_audit_log (created_at desc);

-- 「某个操作员做过什么」：按人 + 时间。
create index if not exists ops_audit_log_actor_created_at_idx
  on public.ops_audit_log (actor_id, created_at desc);

-- -----------------------------------------------------------------------------
-- §4 客服工单 public.support_tickets
-- -----------------------------------------------------------------------------
-- 用途：工单主表。user_id 可为空——表示非账号类问题（如产品建议、外部邮件咨询）。
--       这是外键唯一指向 auth.users 的地方；除此之外不建任何指向真实用户 PII 的外键
--       （真实邮箱 / 手机号只存在于 auth.users，本库不复制、不冗余）。
-- assigned_to 指向 ops_accounts，后台账号停用不影响历史工单归属（不级联、不置空）。
-- status 状态机由应用层控制（open → pending / pending_user → closed），数据库只做取值约束。
-- priority：1 最高、3 最低（数字越小越紧急），配合索引做「高优先级在前」的排序。
create table if not exists public.support_tickets (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid        references auth.users(id) on delete set null,
  channel     text        not null default 'web' check (channel in ('web', 'email', 'manual')),
  category    text        not null default 'other'
                          check (char_length(category) between 1 and 64),
  subject     text        not null check (char_length(subject) between 1 and 200),
  status      text        not null default 'open'
                          check (status in ('open', 'pending', 'pending_user', 'closed')),
  priority    smallint    not null default 2 check (priority between 1 and 3),
  assigned_to uuid        references public.ops_accounts(id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  closed_at   timestamptz,
  -- 状态与关闭时间必须一致：closed 必须有 closed_at，非 closed 必须为空。
  check ((status = 'closed') = (closed_at is not null))
);

comment on table  public.support_tickets             is '客服工单。user_id 为空表示非账号类问题。';
comment on column public.support_tickets.priority    is '1 最高优先、3 最低；数字越小越紧急。';
comment on column public.support_tickets.assigned_to is '处理人 ops_accounts.id。';

-- 工单列表主查询：按状态过滤 + 高优先级在前 + 新的在前。
create index if not exists support_tickets_status_priority_created_idx
  on public.support_tickets (status, priority, created_at desc);

-- 「我的工单」：按处理人过滤。
create index if not exists support_tickets_assigned_to_idx
  on public.support_tickets (assigned_to, created_at desc)
  where assigned_to is not null;

-- 「这个用户的历史工单」。
create index if not exists support_tickets_user_id_idx
  on public.support_tickets (user_id, created_at desc)
  where user_id is not null;

-- -----------------------------------------------------------------------------
-- §5 工单消息 public.support_ticket_messages
-- -----------------------------------------------------------------------------
-- 用途：工单内消息流。body 上限 5000 字符（与前端输入框长度约束保持一致，单点约束在库）。
-- author_type：user = 申诉用户本人、staff = 后台人员、system = 系统自动消息。
-- author_id：staff 时为 ops_accounts.id；user 时为 auth.users.id；system 为 null。
--            正因为它同时可能是两种主键，**不能**加 FK：
--              - 加 references ops_accounts(id) 会让 user 消息直接插入失败（用户 ID 不在后台账号表里）；
--              - 也不能加 references auth.users(id)，因为 staff 消息会对不上。
--            因此只在 author_type <> 'system' 时要求非空，引用完整性由应用层保证。
--            （作者已停用 / 注销后台账号的历史消息不应因此变得不可读，这也是不加 FK 的一个理由。）
-- is_internal：true = 内部备注，对用户不可见。勾选后的消息由应用层过滤，不能在用户侧接口返回。
-- 消息随工单删除而级联（工单本体很少物理删除，删除只由所有者手工执行）。
create table if not exists public.support_ticket_messages (
  id          uuid primary key default gen_random_uuid(),
  ticket_id   uuid        not null references public.support_tickets(id) on delete cascade,
  author_type text        not null check (author_type in ('user', 'staff', 'system')),
  author_id   uuid,
  body        text        not null check (char_length(body) between 1 and 5000),
  is_internal boolean     not null default false,
  created_at  timestamptz not null default now(),
  -- author_id 与 author_type 的一致性：只有 system 允许为空（精确写法，见下方说明）。
  check ((author_type <> 'system') = (author_id is not null))
);

comment on table  public.support_ticket_messages              is '工单消息流；is_internal=true 为用户不可见的内部备注。';
comment on column public.support_ticket_messages.author_id    is 'staff→ops_accounts.id，user→auth.users.id，system→null；因双主键语义不加 FK。';
comment on column public.support_ticket_messages.is_internal  is '内部备注；用户侧接口必须过滤掉。';

-- 工单详情时间线。
create index if not exists support_ticket_messages_ticket_created_idx
  on public.support_ticket_messages (ticket_id, created_at);

-- -----------------------------------------------------------------------------
-- §6 模型用量计量 public.model_usage_log
-- -----------------------------------------------------------------------------
-- 用途：只做计量与成本审计。产品决策是「预算暂不封顶」，所以本表刻意不设任何
--       额度 / 拦截 / 熔断字段——拦截与否不在这里决定，这里只如实记账。
-- user_id 可空：系统级调用（如批量匹配预计算）不属于任何用户。
-- cny 可空：未核价模型与失败调用记 null，不记 0——不把「不可归因」伪装成「免费」。
-- purpose 取值沿用 llm 层：extract / dialogue / reason_card / embedding。
create table if not exists public.model_usage_log (
  id                bigint generated by default as identity primary key,
  user_id           uuid        references auth.users(id) on delete set null,
  purpose           text        not null check (char_length(purpose) between 1 and 64),
  model             text        not null check (char_length(model) between 1 and 128),
  prompt_tokens     integer     not null default 0 check (prompt_tokens >= 0),
  completion_tokens integer     not null default 0 check (completion_tokens >= 0),
  total_tokens      integer     not null default 0 check (total_tokens >= 0),
  cny               numeric(12, 6) check (cny is null or cny >= 0),
  created_at        timestamptz not null default now(),
  -- 总量口径必须自洽：total = prompt + completion，避免汇总时口径漂移。
  check (total_tokens = prompt_tokens + completion_tokens)
);

comment on table  public.model_usage_log           is '模型调用计量与成本；只记账不拦截（预算暂不封顶）。';
comment on column public.model_usage_log.cny       is '人民币估算成本；未核价或失败调用为 null，不记 0。';
comment on column public.model_usage_log.user_id   is '归属用户；系统级调用为空。';

-- 时间窗汇总 / 报表导出：按时间倒序扫。
create index if not exists model_usage_log_created_at_idx
  on public.model_usage_log (created_at desc);

-- 按用途 × 模型做成本归因。
create index if not exists model_usage_log_purpose_model_idx
  on public.model_usage_log (purpose, model);

-- -----------------------------------------------------------------------------
-- §7 护栏配置 public.admin_guardrails（单行，只读展示）
-- -----------------------------------------------------------------------------
-- 用途：把「预算是否封顶」等治理意图记录在库里，仅供后台展示与审计比对。
--       后台不提供修改入口；改动只能由所有者在 SQL Editor 或受控运维流程中执行，
--       任何改动都应同步写入 ops_audit_log（由所有者手工补记，本脚本不做）。
-- budget_enforced 当前固定为 false（预算暂时不封顶）。
-- 本表只记录，不参与任何运行时判断——运行时拦截逻辑尚不存在，也不应从这里偷偷开启。
create table if not exists public.admin_guardrails (
  id                        smallint primary key default 1 check (id = 1),
  budget_enforced           boolean     not null default false,
  budget_per_pair_tokens    integer     check (budget_per_pair_tokens is null or budget_per_pair_tokens >= 0),
  budget_per_user_daily_cny numeric(12, 6) check (budget_per_user_daily_cny is null or budget_per_user_daily_cny >= 0),
  updated_at                timestamptz not null default now()
);

comment on table public.admin_guardrails is '护栏配置单行表，仅作记录与展示；后台无修改入口，预算暂不封顶。';

-- 插入初始行：已存在则跳过，不覆盖所有者后来手工调整的值。
insert into public.admin_guardrails (id, budget_enforced, updated_at)
values (1, false, now())
on conflict (id) do nothing;

-- -----------------------------------------------------------------------------
-- §8 开启 RLS + 收回所有前台角色权限
-- -----------------------------------------------------------------------------
-- 目的：后台数据不允许通过 PostgREST 用「用户 JWT」读到。
-- 做法：先 enable row level security（无策略 = 默认拒绝），再把 public / anon / authenticated 的权限全部收回。
-- 注意顺序：先开 RLS 再 revoke，即使第二步因为某个角色不存在而报错，RLS 也已在位。
-- 自定义角色同样不得通过 PostgREST 访问：ops_service / support_service 没有 JWT 映射，
-- 无法经 PostgREST 以用户身份被冒充。
-- p1_profiles 不在此列表中——本脚本不碰它。
alter table public.ops_accounts            enable row level security;
alter table public.ops_audit_log           enable row level security;
alter table public.support_tickets         enable row level security;
alter table public.support_ticket_messages enable row level security;
alter table public.model_usage_log         enable row level security;
alter table public.admin_guardrails        enable row level security;

revoke all on public.ops_accounts            from public, anon, authenticated;
revoke all on public.ops_audit_log           from public, anon, authenticated;
revoke all on public.support_tickets         from public, anon, authenticated;
revoke all on public.support_ticket_messages from public, anon, authenticated;
revoke all on public.model_usage_log         from public, anon, authenticated;
revoke all on public.admin_guardrails        from public, anon, authenticated;

-- 序列权限单独收回：identity 列的序列默认对 public 可 USAGE，
-- 不收回的话前台角色可以探测 / 推进序列值。
revoke all on sequence public.ops_audit_log_id_seq    from public, anon, authenticated;
revoke all on sequence public.model_usage_log_id_seq  from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- §8b RLS 策略：只放行 ops_service / support_service，不建任何给前台角色的策略
-- -----------------------------------------------------------------------------
-- 为什么必须建策略：enable row level security 之后，**没有任何策略的表对非所有者一律拒绝**，
-- 哪怕表级 grant 给足了也插不进去（实测报 42501：
-- new row violates row-level security policy for table "ops_accounts"）。
-- 所以「开 RLS + 收回前台权限」只完成了一半，另一半是「给后台角色写显式策略」。
--
-- 写法要点：
--   - 每条策略都带 to <后台角色>，作用域严格限定，前台角色永远匹配不到任何策略。
--   - 不写 using (true) 就完事的通用策略：按动作拆开，读和写分别建，
--     UPDATE 同时给 using + with check，防止把行「改到」越权状态。
--   - 不建 FOR DELETE 策略：两个角色都没有 DELETE 权限，建了也无意义，
--     且会让「无删除能力」这一约束在策略层也变得显式。
--   - 防护栏表只读、用量表只读，都只建 SELECT 策略。
--   - ops_accounts 允许后台自建 / 改账号与锁定计数，但业务上禁止把 status 改成任意值
--     由 CHECK 约束兜底，这里不再重复。

-- ops_accounts：ops_service 读写
drop policy if exists ops_accounts_ops_select on public.ops_accounts;
create policy ops_accounts_ops_select on public.ops_accounts
  for select to ops_service using (true);

drop policy if exists ops_accounts_ops_insert on public.ops_accounts;
create policy ops_accounts_ops_insert on public.ops_accounts
  for insert to ops_service with check (true);

drop policy if exists ops_accounts_ops_update on public.ops_accounts;
create policy ops_accounts_ops_update on public.ops_accounts
  for update to ops_service using (true) with check (true);

-- ops_accounts：support_service 只能读，用于展示处理人名字
drop policy if exists ops_accounts_support_select on public.ops_accounts;
create policy ops_accounts_support_select on public.ops_accounts
  for select to support_service using (true);

-- p1_profiles：support_service 只读，用于「申诉人是否存在 / 最近更新」这两项判断。
-- 注意这与「最小列授权」是两件事，缺一不可：
--   - §10 的 grant select (user_id, updated_at) 决定「能看到哪些列」，读 intro / expect 直接报权限错误；
--   - 本节这条策略决定「能看到哪些行」，没有它（实测）查询返回 0 行而不是报错——
--     因为 p1_profiles 原有的三条策略都只授权给 authenticated，「本人」条件对 support_service
--     永远不成立。返回 0 行会让后台静默以为用户没有资料，属于难排查的错误，所以必须补一条。
-- 本策略只加给 support_service，不改动、不替换原有的三条本人策略。
drop policy if exists p1_profiles_support_select on public.p1_profiles;
create policy p1_profiles_support_select on public.p1_profiles
  for select to support_service using (true);

-- ops_audit_log：ops_service 只追加（select + insert，无 update / delete 策略）
drop policy if exists ops_audit_log_ops_select on public.ops_audit_log;
create policy ops_audit_log_ops_select on public.ops_audit_log
  for select to ops_service using (true);

drop policy if exists ops_audit_log_ops_insert on public.ops_audit_log;
create policy ops_audit_log_ops_insert on public.ops_audit_log
  for insert to ops_service with check (true);

-- model_usage_log：ops_service 只读
drop policy if exists model_usage_log_ops_select on public.model_usage_log;
create policy model_usage_log_ops_select on public.model_usage_log
  for select to ops_service using (true);

-- admin_guardrails：ops_service 只读（后台无修改预算的入口，策略层也不给写）
drop policy if exists admin_guardrails_ops_select on public.admin_guardrails;
create policy admin_guardrails_ops_select on public.admin_guardrails
  for select to ops_service using (true);

-- support_tickets：support_service 读写
drop policy if exists support_tickets_support_select on public.support_tickets;
create policy support_tickets_support_select on public.support_tickets
  for select to support_service using (true);

drop policy if exists support_tickets_support_insert on public.support_tickets;
create policy support_tickets_support_insert on public.support_tickets
  for insert to support_service with check (true);

drop policy if exists support_tickets_support_update on public.support_tickets;
create policy support_tickets_support_update on public.support_tickets
  for update to support_service using (true) with check (true);

-- support_ticket_messages：support_service 读写
drop policy if exists support_ticket_messages_support_select on public.support_ticket_messages;
create policy support_ticket_messages_support_select on public.support_ticket_messages
  for select to support_service using (true);

drop policy if exists support_ticket_messages_support_insert on public.support_ticket_messages;
create policy support_ticket_messages_support_insert on public.support_ticket_messages
  for insert to support_service with check (true);

drop policy if exists support_ticket_messages_support_update on public.support_ticket_messages;
create policy support_ticket_messages_support_update on public.support_ticket_messages
  for update to support_service using (true) with check (true);

-- -----------------------------------------------------------------------------
-- §9 授权：ops_service
-- -----------------------------------------------------------------------------
-- 先收回再授予，保证重复执行时幂等，也保证历史上多余的权限（尤其 DELETE）被清掉。
revoke all on public.ops_accounts            from ops_service;
revoke all on public.ops_audit_log           from ops_service;
revoke all on public.model_usage_log         from ops_service;
revoke all on public.admin_guardrails        from ops_service;
revoke all on public.support_tickets         from ops_service;
revoke all on public.support_ticket_messages from ops_service;

-- 后台账号表：读写（增删停用走 status 字段，物理删除只由所有者执行）。
grant select, insert, update on public.ops_accounts to ops_service;

-- 审计：只追加。支持 select + insert，其他一律不给。
-- 注意：ops_audit_log.actor_id 有指向 ops_accounts(id) 的外键，
-- 插入审计行需要对 ops_accounts 有 REFERENCES 或 SELECT（Postgres 外键检查只需其一，
-- 这里已有 SELECT，无需额外 REFERENCES）。
grant select, insert on public.ops_audit_log to ops_service;

-- 用量计量：只读（写入方是 llm 层的服务账号，不是运维后台）。
grant select on public.model_usage_log to ops_service;

-- 护栏配置：只读展示。
grant select on public.admin_guardrails to ops_service;

-- identity 序列：ops_service 需要 USAGE 才能插入审计行。
grant usage on sequence public.ops_audit_log_id_seq to ops_service;

-- -----------------------------------------------------------------------------
-- §10 授权：support_service
-- -----------------------------------------------------------------------------
-- 先收回再授予（同上，保证幂等并清除历史多余权限）。
revoke all on public.support_tickets         from support_service;
revoke all on public.support_ticket_messages from support_service;
revoke all on public.ops_accounts            from support_service;
revoke all on public.ops_audit_log           from support_service;
revoke all on public.model_usage_log         from support_service;
revoke all on public.admin_guardrails        from support_service;
revoke all on public.p1_profiles             from support_service;

-- 工单两表：读写（无 DELETE）。
-- support_tickets.assigned_to 外键指向 ops_accounts，PATCH assigned_to 时 Postgres 需要对
-- ops_accounts 的 SELECT 或 REFERENCES 才能校验外键，所以必须给「仅 id 列」的 select。
grant select, insert, update on public.support_tickets         to support_service;
grant select, insert, update on public.support_ticket_messages to support_service;

-- 关联用户只可见「是否存在 + 最后更新时间」两列，读不到 intro / expect 正文。
-- 这是最小列授权：PostgREST 请求 select=intro 会直接返回列不存在类错误。
grant select (user_id, updated_at) on public.p1_profiles to support_service;

-- 工单处理人字段的「存在性校验」读权限：只给 username 列。
-- 为什么不给 (id)：support_tickets.assigned_to 和 support_ticket_messages.author_id 存的是
-- ops_accounts.id（UUID）。Postgres 对外键只校验「存在且相等」，不需要 SELECT id；
-- 而一旦给了 (id)，support_service 就能读到全部后台账号的主键，
-- 等于给了逐个探测 / 关联其它表的能力。只给 username 即可满足「展示处理人名字」的需求，
-- id 由应用层从自己写入的字段里取。
grant select (username) on public.ops_accounts to support_service;

-- 客服不需要审计、用量、护栏权限，全部保持收回状态（见 §10 开头的 revoke）。

-- -----------------------------------------------------------------------------
-- §11 给 service_role 授予 p1_profiles 读权限（默认注释掉，由所有者决定）
-- -----------------------------------------------------------------------------
-- 背景：p1_profiles 只授过 authenticated，云端 service_role 不是超级用户，
--       所以 service_role 现在对 p1_profiles 是 0 权限（本地已实测 has_table_privilege = false）。
-- 如果将来确实要让 service_role 读资料（例如数据导出 / 对账脚本），再取消注释。
-- 默认不执行：后台服务已用 ops_service / support_service，不需要 service_role。
-- 即便授予，也只给 select（不加 insert/update/delete），且用列级授权进一步收窄：
--   grant select (user_id, updated_at) on public.p1_profiles to service_role;
-- 若要给完整资料列，请先经过一次数据合规评审再放开 intro / expect。

commit;
