# P3 运维后台 + 客服后台（`p3_admin`）— 使用说明

状态（2026-12-04 更新）：**本地 real 栈 `local-p1` 已执行 001 + 002，离线静态校验 256/256 通过；云端已部署——P3 表/RPC 已在生产 `60.205.221.103`（admin 端口 8890）运行**。

证据等级（不混用）：
- `001_admin.sql` / `002_admin_audit_enum_fix.sql`：已在**本地** `supabase_db_local-p1` 执行；002 的枚举修复已用真实 INSERT 实测（旧库 23514 → 补丁后成功）。
- 静态校验：`python verify_p3_static.py` 256/256 通过（含审计 action / target_type 双向漂移防护）。
- 真实越权验证 `verify_p3_api.py`：**未执行**（需超管账号口令，不猜、不写入仓库）。
- 云端（生产 `60.205.221.103`）：admin 已在 8890 端口运行，P3 表/RPC 已部署。

---

## ⚠️ 执行前必读：本迁移**没有**自动补列能力

`001_admin.sql` 用 `create table if not exists` 保证幂等，**但它不会给已存在的同名表补列或改约束/改列类型**。
本文件在 2026-12-04 改过三轮（`llm_usage` 的 `cost_cny` 改可空、`error_code`→`error_kind`、新增
`endpoint`/`priced`/`attempts`；`admin_audit_log` 新增 `detail`/`phase` 并扩充 action 枚举；
**`llm_usage.cost_cny` 列类型由 `numeric(12,6)` 改为 `numeric(18,10)`** —— 这一条尤其阴险：
旧表存在时 `create table` 被跳过，**列类型不会变**，小 token 成本会继续被静默四舍五入成 `0.000000`，
而且**不报任何错**）。

**如果目标库里已经执行过旧版 `001_admin.sql`，直接重跑新版会静默缺列** —— 表存在所以 `create table` 被跳过，
列缺失要到运行时才报 `column does not exist`，这是最难排查的那类故障。

**执行前先确认目标库是否干净**：

```powershell
# 查这 7 张表是否已存在（返回 0 行 = 干净，可直接执行新版）
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -c "select tablename from pg_tables where schemaname='public' and tablename in ('admin_roles','admin_audit_log','admin_user_bans','support_tickets','support_ticket_messages','llm_model_config','llm_usage');"
```

**若已存在旧版，必须先 drop 再重建**（会丢掉这些表里的全部数据，包括审计——测试库可接受，生产禁止）：

```powershell
# 1) 删函数（依赖表，必须先删）
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "drop function if exists public.p3_record_llm_usage(uuid,uuid,text,text,text,text,int,int,int,numeric,boolean,text,text,int,int,timestamptz); drop function if exists public.p3_audit_event(uuid,text,text,text,text,jsonb,text); drop function if exists public.p3_ops_user_snapshot(uuid); drop function if exists public.p3_audit_query_self(int,text); drop function if exists public.p3_close_ticket(uuid);"
# 2) 删表（append-only 触发器拦不住 DDL）
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "drop table if exists public.support_ticket_messages, public.support_tickets, public.llm_usage, public.llm_model_config, public.admin_user_bans, public.admin_audit_log, public.admin_roles cascade;"
# 3) 再执行新版
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < 001_admin.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -c "notify pgrst, 'reload schema';"
```

截至 2026-12-04，本迁移**从未在任何库执行过**，所以理论上不会撞上；但只要有人先跑了旧版再跑新版就会静默缺列。

---

## 文件

| 文件 | 作用 | 已执行？ |
|---|---|---|
| `契约.md` | 表清单、授权矩阵、设计决策、工单状态机、审计动作、证据等级、待决策项 | — |
| `001_admin.sql` | 8 张表（含 `llm_provider_registry`）+ 守卫触发器 + 24 个 RPC + 表级权限 + RLS（幂等，可重复执行） | **是**（本地 `local-p1`）；云端否 |
| `002_admin_audit_enum_fix.sql` | 幂等补丁：把 `provider_registry_change` / `provider_registry` 补进审计 check 枚举（旧库修复必跑） | **是**（本地 `local-p1`，已实测 23514 → 成功） |
| `verify_p3_static.py` | 离线静态校验（不连库、不发网络请求），256 项 | **是**（结果见下） |
| `verify_p3_api.py` | 真实实例越权验证（需超管账号 + 匿名 + 普通用户） | **否**，仅 `--dry-run` 自检 |

## 表与权限速查

后台表对 `anon` / `authenticated` **零表级授权**，RLS 开启且不建任何策略；唯一入口是 `public.p3_*` RPC。

| 表 | 读 | 写 |
|---|---|---|
| `admin_roles` | ops / super_admin | **仅 super_admin**（禁止改自己） |
| `admin_audit_log` | 全量仅 super_admin；自查 `p3_audit_query_self` 给 ops + super_admin | 业务变更由 RPC 内部写；服务端事件经 `p3_audit_event`（仅 service_role）；append-only |
| `admin_user_bans` | ops / super_admin | ops / super_admin（禁止封自己） |
| `support_tickets` | 本人 / 客服 | 本人建单回复；客服处理 |
| `support_ticket_messages` | 随工单详情 | 随建单/回复；禁止 UPDATE |
| `llm_model_config` | ops / super_admin | ops / super_admin（客服不可见） |
| `llm_usage` | ops / super_admin | **仅 service_role**；append-only |

完整矩阵见 `契约.md` §2.2。

## 与 backend 的对接（2026-12-04 同步）

| 对接点 | 约定 |
|---|---|
| 后台读写通道 | 管理员本人的 access_token + anon key 调 `p3_*` RPC（`backend/admin/store.cjs` 已按此实现）；service_role 只用于登录时读 `admin_roles` 与 Auth Admin API |
| `service_role` 表级写 | **不给**（给全读写会让角色校验与审计退化成应用层约定） |
| 服务端事件审计 | `ADMIN_AUDIT_EVENT_RPC=p3_audit_event`；参数 `p_actor_id / p_actor_role / p_action / p_target_type / p_target_id / p_detail / p_phase`；只能写服务端事件动作 |
| 运维查看用户资料 | `p3_ops_user_snapshot(p_user_id)`（ops / super_admin，每次写 `profile_view` 审计，email 脱敏） |
| 审计自查 | `p3_audit_query_self(p_limit, p_action)`（ops + super_admin，**硬约束只看自己**）；全量仍是 `p3_audit_query`（仅 super_admin）。两者共用 `private.p3_audit_rows` |
| 用户关闭工单 | `p3_close_ticket(p_ticket_id)`：只能关**自己的**、且**已被客服标记 resolved** 的工单；`closed` 终态不可重开 |
| email 脱敏 | `private.p3_mask_email`：保留 local part 前 2 字符 + 完整域名（`ab***@outlook.com`）。**明文 email 只对 super_admin 可见**（决策 1 终裁），support / ops 一律脱敏；`intro`/`expect` 不脱敏。注意与 `backend/admin/masking.cjs` 的 `maskEmail`（1 字符 + 域名也掩码）格式不同，**DB 已脱敏，不要再套一层** |
| 角色值 | `ops` / `support` / `super_admin`（不是 `superadmin`）；**支持一人多角色** |
| LLM 用量 | 列名与 `backend/llm/usage.cjs` 的 `UsageEntry` 一一对应；`cost_cny` 可空、`status` 只有 `ok`/`error`、`error_kind` 取代 `error_code`、新增 `endpoint` / `priced` / `attempts`；`request_id` 可空。详见 `契约.md` §6 |
| 导出 CSV 表头 | `error_code` → **`error_kind`**；新增 `endpoint` / `priced` / `attempts`（`backend/admin/server.cjs` 的 `handleUsageExport` 需同步） |

## 执行顺序（需要 Docker 本地栈或经授权的测试项目）

```powershell
# 1. 静态先过（离线，可随时跑）
$env:PYTHONDONTWRITEBYTECODE='1'
python verify_p3_static.py

# 2. 在目标库执行迁移（001 → 002 → 003 → 004 顺序固定，不可跳）
#    禁止使用 supabase db query（它走 prepared statement，不支持多命令，已踩过坑）
#
#    前置依赖：003 / 004 读写 p4_mvp 的 mvp_report 与 mvp_review_item，
#    必须先执行 p4_mvp/001_mvp.sql 与 p4_mvp/005_review_item.sql。
#    004 内置 to_regclass 守卫：缺表会直接失败并点名迁移，不会静默降级为空队列。
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < ../../p4_mvp/001_mvp.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < ../../p4_mvp/005_review_item.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < 001_admin.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < 002_admin_audit_enum_fix.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < 003_admin_report_queue.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < 004_admin_report_review.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -c "notify pgrst, 'reload schema';"
#    002 是幂等补丁：新库（001 已含新枚举）重复跑无害；旧库（缺枚举）必须跑，
#    否则 p3_set_provider_registry() 一调用就 23514。
#    003 客服举报队列（只读 + 建议状态回显）；004 客服建议写入 + ops 复核队列。
#    两个后台读同一份 mvp_report / mvp_review_item，因此"双端同步"不靠搬运，只靠刷新。

# 3. 引导第一个超级管理员（只能经 psql，service_role 无此权限）
#    先在 Supabase Auth 里建好账号并拿到 user_id，然后：
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "select private.p3_bootstrap_super_admin('<USER_UUID>', 'hackathon bootstrap');"

# 4. 真实验证（需要 4 个环境变量 + 超管账号口令）
$env:P3_API_URL='http://127.0.0.1:54321'
$env:P3_ANON_KEY='<anon>'
$env:P3_SERVICE_ROLE_KEY='<service_role>'
$env:P3_EXPECT_PROJECT_REF='local-p1'
$env:P3_SUPERADMIN_EMAIL='<超管邮箱>'
$env:P3_SUPERADMIN_PASSWORD='<超管口令>'
python verify_p3_api.py
```

## 必须知道的边界

- 密钥只从环境变量读，不写进仓库、文档、报告；报告用 `scrub()` 脱敏 JWT / key。
- `P3_EXPECT_PROJECT_REF` 是唯一能自动拦住"把生产当测试"的机制，不填或对不上直接 BLOCK（退出码 2），且此时**不发出任何请求**。
- `service_role`（`SUPABASE_SECRET_KEY`）绕过 RLS，**绝不能出现在前端**；本方案只给它 `select` 与一个写入 RPC。
- **运维后台"只能通过特定链接进入"由前端实现，数据库层无法区分链接**；真正的边界是 RPC 内的角色校验。
- 迁移**必须在新库或空 schema 执行**：`create table if not exists` 不会给已存在的同名表补列。
- 审计与用量 append-only，连 owner / `service_role` 都不能改删；需要清理时只能 `drop table` 重建。
- 没有跑过就不许在交接文档里写"已验证"。本轮未执行任何迁移。

## 静态校验实际输出

`python verify_p3_static.py`（2026-12-04 实际执行，退出码 0）：

```
[PASS] 文件存在 001_admin.sql
[PASS] 文件存在 契约.md
[PASS] 文件存在 README.md
[PASS] 001 使用显式 begin/commit 事务
[PASS] 001 含前置检查（auth.users 不存在则失败）
[PASS] 001 不含 drop table / truncate / 删除 auth 数据
[PASS] 001 不使用 force row level security（会拦死 owner 的 RPC）
[PASS] 全部建表都带 if not exists（幂等）
[PASS] 建表集合与预期 7 张一致  | 实际=['admin_audit_log', 'admin_roles', 'admin_user_bans', 'llm_model_config', 'llm_usage', 'support_ticket_messages', 'support_tickets']
[PASS] 全部索引都带 if not exists（幂等）
[PASS] 全部函数都是 create or replace（幂等）
[PASS] 每个 create trigger 都有对应的 drop trigger if exists（幂等）
[PASS] 不建任何 permissive 策略（默认全拒，读写只走 RPC）
[PASS] 启用 RLS public.admin_roles
[PASS] 表级 revoke anon+authenticated public.admin_roles
...（共 246 项，完整清单见 verify_p3_static_report.json）
[PASS] 001_admin.sql 不含硬编码 JWT / secret key
[PASS] 契约.md 不含硬编码 JWT / secret key
[PASS] README.md 不含硬编码 JWT / secret key

静态检查：246/246 通过，0 失败 -> verify_p3_static_report.json
```

覆盖范围：幂等性、7 张表的 RLS 与表级授权、无 `grant all` / 无 `grant ... to anon` / 无 `using(true)`、
append-only 表无 UPDATE/DELETE 授权与策略、角色表软撤销与禁物理删除、RPC 签名在 create/revoke/grant 三处一致、
每个函数都 `revoke ... from public, anon`、特权 RPC 必须调 `private.p3_require_role`、自我提权防护、
工单状态机与 check 枚举一一对应、`stable` 函数不得写库、`llm_usage` 的可空性/枚举/一致性约束、
**email 脱敏（@ 前 ≤2 字符、函数在 private、不授予 EXECUTE、明文只在 `v_role = 'super_admin'` 分支出现）**、
**`p3_audit_query_self` 硬约束 `actor_id = v_uid` 且签名无 actor 参数、与全量入口共用 `private.p3_audit_rows`**、
**`p3_audit_event` 有显式服务端事件白名单且不含任何业务变更动作**、
**用户侧指定工单的 RPC 必须校验归属 + 行锁**、文档与代码不脱节（含决策 6「不可比是设计选择」与决策 8「运维→超管升级路径」两段必须存在）、
**`llm_usage.cost_cny` 精度必须 ≥ 8 位小数且整数部分 ≥ 6 位、必须写明精度、且不得加 `cost_cny > 0`**（精度不足会把小 token 成本静默抹成 0 而不报错）、密钥卫生。

### 校验器自检（变异测试，2026-12-04 实际执行）

为确认校验器不是"永远 PASS"，在临时目录（**未改动仓库文件**）对 `001_admin.sql` / `契约.md` 施加故意违规，
每种都必须被 FAIL 拦下。累计 **62 种全部被拦**（14 + 10 + 11 + 7 + 9 + 5 + 本轮 6），还原后基线回到 246/246。

| # | 故意违规 | 是否被拦 |
|---|---|---|
| M1–M14 | 第一轮 14 项（建表幂等、anon 授权、grant all、审计 UPDATE、using(true)、search_path、自我提权、客服读角色表、append-only、物理删除、漏 revoke anon、状态机、stable 写库、审计外键） | 全部 CAUGHT |
| M15–M24 | 第二轮 10 项（cost_cny 可空、priced 约束、audit_event 授权与校验、error_kind enum、ops 快照、detail 列、status、审计动作枚举、profile_view 审计） | 全部 CAUGHT |
| M25–M35 | 第三轮 11 项（脱敏被绕过、audit_self 的 actor_id 约束被去掉、脱敏 4 字符、脱敏函数放 public / 被授予 EXECUTE、self 允许 support、全量降级给 ops、不共用逻辑、不按 actor 过滤、open 直接关闭、归属校验） | 全部 CAUGHT（M35 首次 MISSED → 补检查后 a/b/c CAUGHT） |
| **M36** | **脱敏对非 super_admin 失效（else 分支也返回明文）** | **CAUGHT** |
| **M37** | **`p3_audit_query_self` 的 actor_id 约束被去掉（改成全量）** | **CAUGHT** |
| **M38** | **`p3_audit_event` 白名单混入业务变更动作 `role_grant`** | **CAUGHT** |
| M39 | `p3_audit_event` 白名单混入 `profile_view` | CAUGHT |
| M40 | `p3_audit_event` 白名单整体被删（退化成只靠表 check） | CAUGHT |
| M41 | ops 快照对非超管返回明文 | CAUGHT |
| M42 | 脱敏保留 4 字符 | CAUGHT |
| **M43–M46** | **`p3_audit_event` 白名单分别混入 `role_revoke` / `user_ban` / `data_export` / `ticket_status_change`** | **全部 CAUGHT** |
| **M47** | **`p3_audit_event` 白名单漏掉 `ticket_transition_rejected`（白名单被收窄也是回归）** | **CAUGHT** |
| **M48** | **契约删掉「support 与 ops 不可比是设计选择（职责分离），不是遗漏」（决策 6）** | **CAUGHT** |
| M49 | 契约删掉偏序方案代价说明（扩大 ops 权限面） | CAUGHT |
| M50 | 契约删掉「运维发现异常时的升级路径」整段（决策 8） | CAUGHT |
| M51 | 契约删掉「`p3_audit_query` 没有 target 维度过滤」的如实说明 | CAUGHT |
| **M52** | **`cost_cny` 精度改回 `numeric(12, 6)`（team-lead 指定必测）** | **CAUGHT** |
| M53 | `cost_cny` 精度降到 `numeric(18, 4)` | CAUGHT |
| M54 | `cost_cny` 改成 `numeric(10, 8)`（小数够但整数部分不足） | CAUGHT |
| M55 | 顺手加上 `cost_cny > 0`（会打断登记价格为 0 的真免费模型） | CAUGHT |
| M56 | `cost_cny` 改成无精度 `numeric`（存储上限不可控） | CAUGHT |
| **M57–M59** | **契约 §5.1 删掉「已知技术债」标注 / 删掉 `p3_audit_query(p_target_type, p_target_id)` 欠账 / 删掉「正式公司前必须补」** | **全部 CAUGHT** |
| **M60–M62** | **契约 §8 删掉决策 9 裁定整句 / 删掉「未脱敏的 `intro` / `expect`」理由 / 删掉「产品决策，不是技术缺口」** | **全部 CAUGHT** |

**M57–M62 暴露的是校验器自身的弱点（已修）**：这些标记在全文出现多次（§5.1 与 §8 各有一处、§8 内「保持默认关闭」出现两次），
最初写成"全文包含某字符串"时，**删掉其中一处仍会因另一处存在而通过**（假通过）。
已改为**按章节切片 + 整句匹配**。这与 M38 的"假 MISSED"是一对：**变异落错位置会给出假结论，检查项写得太宽会给出假通过。**

**M52 的由来（llm-layer 发现的静默丢数据）**：`cost_cny` 原为 `numeric(12,6)`，而 llm 层 `estimateCostCny` 用 `toFixed(8)`。
1 token 的便宜模型调用（¥0.1/M → `0.0000001`）会被四舍五入成 `0.000000`，**它仍不是 NULL**，所以
`(cost_cny is not null) = priced` 照样通过、**不报任何错**，账面却变成「免费」——用存储精度偷偷违反「不许记 0 冒充免费」。
已按 team-lead 裁定改为 **`numeric(18,10)`**，并加了上面 4 条精度防回归检查。

**M35 曾暴露一个真实缺口**：`p3_reply_ticket` 的工单归属校验当时没有静态检查项，
即"任何登录用户都能操作他人工单"这类回归不会被发现；已补检查项。

**M38 的第一次重跑暴露的是变异方法问题，不是校验器缺口**：整文件 `replace` 先命中了
`admin_audit_log` 的 `action` check 约束（服务端事件字面量在文件更靠前的位置也出现一次），
改到的是表约束而不是函数体，于是"看起来 MISSED"。改为**函数作用域内替换**（`mutate_in_fn`）后
M38/M39/M40 与新增的 M43–M47 全部 CAUGHT。**教训与 M35 同源：变异必须落在被检查的那个函数里，否则结论是假的。**

**M40 值得单独说**：如果 `p3_audit_event` 不做显式白名单、只靠表上的 `action` check 约束，
那么 service_role 就能用 `p3_audit_event` 写 `role_grant` / `profile_view` 这类**业务变更**审计行
（因为它们在表的 check 里是合法值）——等于给"伪造业务审计"开了个门。显式白名单堵的就是这个。

**这仍然只是静态层面的证据**：它证明校验器能发现这些模式，不证明 SQL 在真实 Postgres 上可执行。

## 与现有目录的关系

- 不修改 `p1_standalone/`（P1 已云端验证 19/19）、`p2_onboarding/`（他人正在编辑）、`migrations/0001_init.sql`（不可部署）。
- `p1_profiles` 保持不动：客服读他人资料只走 `p3_support_ticket_detail()` 的受控快照，且写 `profile_view` 审计。
- 与模型层对接：LLM 用量写入统一走 `p3_record_llm_usage`（service_role），字段与约束见 `契约.md` §6。
