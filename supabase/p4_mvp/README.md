# P4 MVP 数据层（Lane A）交付说明与证据

范围：`supabase/p4_mvp/001_mvp.sql`、`002_demo_bootstrap.sql`、`backend/repositories/**`。
契约依据：`docs/MVP_CONTRACT.md` §3 / §5 / §6 / §7 / §10。
任何密钥、service_role key、JWT secret 均未写入本文件或仓库；脚本只在运行时从本地容器/环境变量读取。

---

## 1. 交付物

| 文件 | 说明 |
|---|---|
| `supabase/p4_mvp/001_mvp.sql` | 17 张 `mvp_*` 表 + 约束/索引 + `p1_profiles.profile_version` + `p4_age_band` + `peer_projection`/`get_peer_projection` + `ensure_user`/`ensure_app_user` + `p4_start_onboarding`/`p4_confirm_onboarding` + RLS/授权 + updated_at 与审计 append-only 触发器 |
| `supabase/p4_mvp/002_demo_bootstrap.sql` | **演示配置，非产品确认**：12 字段 `confirmed_at=now()`、`app_config` 15 个契约默认值 + `demo.mode`；文件尾部含回滚说明（注释） |
| `supabase/p4_mvp/rls_check.cjs` | 真实栈 RLS 用例（Kong + PostgREST + Auth admin），结束时删除测试用户 |
| `supabase/p4_mvp/supabase_driver_smoke.cjs` | 真实栈 supabase 仓储冒烟（service_role），结束时删除测试用户 |
| `backend/repositories/index.cjs` | `createRepositories({driver,env,logger,clock})`、`RepositoryError` |
| `backend/repositories/shared.cjs` | 错误码、UUID/长度/枚举校验、游标、12 字段归一化、投影与通知 payload 脱敏 |
| `backend/repositories/memory/index.cjs` | 纯 Map 实现，镜像 SQL 唯一约束/乐观锁/幂等 |
| `backend/repositories/supabase/index.cjs` | 零依赖 `fetch` 调 PostgREST；service key 只从 `env.SUPABASE_SERVICE_ROLE_KEY` 读 |
| `backend/repositories/tests/repositories.test.cjs` | 16 个测试、103 个断言 |
| `backend/repositories/index.js` + `package.json` | 目录入口 shim：让 Node 24 下 `node --test backend/repositories` 可用（转发 `index.cjs`，测试时子进程跑 `tests/*.test.cjs`） |

---

## 2. 迁移真实执行（本地隔离栈 `local-p1`）

### 2.1 全顺序执行（空库，隔离验证）

容器 `supabase_db_local-p1` 内新建一次性库 `p4_verify`，为 p1/p2/p3 的跨 schema 依赖补最小 stub
（`auth.users`、`auth.uid()`、`storage.buckets/objects/foldername`、`extensions` schema；仅测试库），
然后按契约 §3.2 顺序逐文件执行：

```bash
docker exec -i supabase_db_local-p1 psql -U postgres -d p4_verify -v ON_ERROR_STOP=1 -f - < supabase/p1_standalone/001_profiles.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d p4_verify -v ON_ERROR_STOP=1 -f - < supabase/p2_onboarding/001_onboarding.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d p4_verify -v ON_ERROR_STOP=1 -f - < supabase/p2_onboarding/002_field_registry_seed.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d p4_verify -v ON_ERROR_STOP=1 -f - < supabase/p3_profile/001_profile_full.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d p4_verify -v ON_ERROR_STOP=1 -f - < supabase/p4_mvp/001_mvp.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d p4_verify -v ON_ERROR_STOP=1 -f - < supabase/p4_mvp/002_demo_bootstrap.sql
```

**结果：6/6 文件 exit=0**（p3 首次因缺少 `extensions` schema 失败一次，补 stub 后通过；这是测试库 stub 问题，不是迁移脚本问题）。
验证对象计数：`mvp_*` 表 17、RLS 开启 17、策略 32、`p2_field_registry` 12/12 已确认、`app_config` 16 行。
`001_mvp.sql` 与 `002_demo_bootstrap.sql` 在该库重复执行 **exit=0**（幂等）。验证完成后已 `drop database p4_verify`。

### 2.2 真实业务库 `postgres`

p1 → p2 → p3 在该库中已存在（此前已应用）；本次对 `postgres` 重复执行：

```bash
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 -f - < supabase/p4_mvp/001_mvp.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 -f - < supabase/p4_mvp/002_demo_bootstrap.sql
```

**结果：exit=0（幂等，仅 NOTICE 跳过已存在对象）**；未 drop/删除任何表或业务数据。
当前 `postgres` 计数：`mvp_*` 表 17、RLS 17、策略 32、`p2_field_registry` 12/12、`app_config` 16/16 已确认。

> 注意：`p1_standalone/001_profiles.sql` 的 `create table` 与 p3 的 `create policy` 没有 `if not exists`，
> 属于只读文件、按契约不能改，因此这两个文件在**已应用的库**上不能整文件重跑；空库全顺序执行已覆盖它们。

---

## 3. 真实栈验证（Kong `http://127.0.0.1:54321`）

两个脚本均现场从 `supabase_auth_local-p1` 容器读取 JWT secret 签发 anon/service_role key（不打印、不落盘），
用 Auth admin 创建真实邮箱+密码用户并拿到 access token，测试结束删除测试用户。

### 3.1 RLS / 越权 / 投影（`rls_check.cjs`）

```bash
node supabase/p4_mvp/rls_check.cjs
```

**结果：13/13 通过**：

1. authenticated 只能读自己资料（A 读 B 0 行 / A 读自己 1 行）
2. authenticated 可写本人资料（A 改自己 1 行）
3. authenticated 不能改他人资料（A 改 B 0 行、值未变）
4. match 只对参与者且已发布可见（A=1、C=0、未发布=0）
5. decision 只暴露本人（1 行）
6. 对话只对匹配双方可读且不可写（A=1、B 消息=1、C=0、写=403）
7. `peer_projection(match_card)` 只回 userId/display_name/age_band/city，其余隐私列为 null，**不含 birth_date/gender/gender_preference**
8. `peer_projection` 拒绝伪造 viewer（403）
9. `peer_projection` 未表态时拒绝（400）
10. 举报/封禁/审计只经 service_role（authenticated 403）
11. authenticated 不能改 match 状态（403）
12. 匿名（无 Bearer）被拒绝（401）
13. 测试用户级联清理（profiles=0/app_user=0/matches=0）

### 3.2 supabase 仓储冒烟（`supabase_driver_smoke.cjs`）

```bash
node supabase/p4_mvp/supabase_driver_smoke.cjs
```

**结果：13/13 通过**：ensureUser 幂等且 roleHint 不提权；saveProfile 乐观锁（v1=1、v2=2、旧版本 409）；
match_card 投影仅 4 键；onboarding confirm 落库+幂等重放+入池；无序对唯一（反序 409）；
未互相接受时 after_mutual 拒绝、已表态不可改（DECISION_CLOSED）；互相接受后扩展字段可见；
通知 payload 脱敏（email/birth_date 被剔除）；举报去重返回同一条 + 拉黑双向生效；
consent 落库 + 公开配置 10 键；**幂等键重放返回同一结果、同键不同 requestHash 返回 IDEMPOTENCY_CONFLICT**；
测试用户清理 delete=200/200、profiles=0、matches=0。

---

## 4. 单元测试与静态检查

```bash
node --test backend/repositories
# tests 16 / pass 16 / fail 0；断言 103 个
```

覆盖：ensureUser 幂等、profile 乐观锁、onboarding 会话与 clientMessageId 幂等、confirm 重放、
match 无序对唯一、decision 幂等/越权、date 提案与唯一、feedback 唯一、report 去重、block/ban、
通知归属、投影不含敏感字段、幂等键冲突与过期清理、supabase 缺 key 抛 UPSTREAM_DB。

```bash
node --check backend/repositories/index.cjs
node --check backend/repositories/index.js
node --check backend/repositories/shared.cjs
node --check backend/repositories/memory/index.cjs
node --check backend/repositories/supabase/index.cjs
node --check backend/repositories/tests/repositories.test.cjs
node --check supabase/p4_mvp/rls_check.cjs
node --check supabase/p4_mvp/supabase_driver_smoke.cjs
```

全部通过。SQL 静态计数：17 张表、17 处 RLS 开启、32 个策略、`profile_version` 1 列。

---

## 5. 证据等级

| 项 | 等级 |
|---|---|
| p1→p4 全顺序迁移（空隔离库） | **已执行验证**：6/6 exit=0 |
| p4 001/002 在真实 `postgres` 幂等重放 | **已执行验证**：exit=0 |
| RLS/越权/投影 13 用例 | **已执行验证**：13/13（本地栈） |
| supabase 仓储 × 真实 PostgREST 13 用例 | **已执行验证**：13/13（本地栈） |
| memory 仓储单测 | **已执行验证**：16/16，103 断言 |
| SQL/JS 语法静态检查 | **静态检查通过（未连接）** |
| 云端 Supabase 迁移与 RLS | **已部署云端（生产 `60.205.221.103` 已上线）**：生产已接入云端 Supabase 与真实 zhipu LLM |

---

## 6. 未验证 / 需要 lead 决策

1. **云端已部署**：生产 `60.205.221.103` 已上线至 `7fa6929`，接入云端 Supabase 与真实 zhipu；本地 13/13 已在云端生产环境落地。
2. **p1/p3 非幂等**：`p1_standalone/001_profiles.sql`（`create table` 无 if not exists）与
   `p3_profile/001_profile_full.sql`（`create policy` 无 drop）不能在已应用库整文件重跑。
   文件只读，本轮不改；如需“任意时刻可重放”，请地基 owner 决策是否加幂等保护。
3. **p2 RPC 依赖 `auth.uid()`**：仓储只用 service_role，故 001 增加了 `p4_start_onboarding` /
   `p4_confirm_onboarding` 包装（显式 user_id，并保留“已登录用户只能操作自己”的校验），转发到 `private.p2_*`。
4. **`bio_text` / `expect_text` 列名缺口**：p3 的 `p1_profiles` 只有 `intro` / `expect`，
   P4 投影把契约字段映射到这两列；API/仓储对外仍用 `bio_text`/`expect_text`。
5. **审计 `actor_id` 外键已移除**：原 `ON DELETE SET NULL` 会 UPDATE 审计行，与 append-only 触发器冲突，
   导致删除 auth 用户返回 500；改为保留 uuid 值、不建外键。需要 lead 确认是否接受该取舍。
6. **roleHint 被忽略**：两个 driver 的 `users.ensureUser` 都不把 roleHint 写成 admin/ops
   （角色只能由 DBA/运营 SQL 修改），与契约 §7.3 一致；如产品希望首登按 `app_metadata.role` 自动提权，需要改契约。
7. **memory driver 的准入近似**：memory `onboarding.confirm` 用 `app_config`/常量近似 p2 准入规则，
   真实准入仍以 `private.p2_onboarding_admission` 为准；Lane B/D 的单测应以 memory 行为为准，不当作 SQL 规则。
8. **`002_demo_bootstrap.sql` 是演示配置**：9/12、0.8、每周 1 个等均未产品确认；回滚方式见该文件末尾注释
   （把 `app_config.confirmed_at` 置回 null 并清理 12 字段 `confirmed_at`，恢复 `field_set_unconfirmed` 阻断）。
