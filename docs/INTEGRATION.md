# 集成与端到端说明（INTEGRATION）

本文件记录“怎么把各 lane 接起来跑”：组合根、启动命令、E2E 双 driver、已知适配差异与本地栈注意事项。
契约看 `docs/MVP_CONTRACT.md`；证据四档与历史看 `docs/STATUS.md`。

更新：2026-12-04（本轮复跑：503/503、46/46、69/69、69/69）

---

## 1. 组合根

`backend/bootstrap/runtime.cjs` 是唯一组合根，把五条 lane 装进一个进程：

```
Lane A repositories (memory | supabase)
  + Lane B engines/onboarding
  + Lane C engines/matching + engines/dialogue
  + Lane D engines/safety + api/app.cjs
  + 可选 LLM（LLM_PROVIDER：未设置=降级 / mock=确定性 / zhipu|deepseek|local=真实）
        ↓
createRuntime(...) → { app, handler, repos, engines, config, refreshConfig, ... }
```

要点：

- **同步创建**：`createRuntime` 同步执行，启动自检失败立即 throw；配置快照随后由 `runtime.refreshConfig()` 异步补齐并重建引擎。
- **零依赖**：只用 Node 内置模块；supabase driver 只连 env 指定的 URL。
- **只做适配，不改算法**：边界转换集中在 runtime，业务规则留在引擎/仓储。
- `npm run api`（`backend/api/server.cjs`）与 `backend/scripts/e2e.cjs` 共用同一组合根，避免“测试能过、服务不同”。

`backend/index.js`、`web/tests/index.js`、`backend/repositories/index.js` 是 Node 24 目录测试的入口 shim，不含业务逻辑。

---

## 2. 启动命令

| 命令 | 作用 | 默认 |
|---|---|---|
| `npm test` | 后端全量单测（`node --test "backend/**/*.test.cjs"`） | 503/503 pass |
| `npm run test:web` | 前端纯函数单测（`node --test "web/tests/**/*.test.cjs"`） | 46/46 pass |
| `npm run e2e` | 双用户闭环（memory driver + mock LLM） | 69/69 PASS |
| `E2E_DRIVER=supabase node backend/scripts/e2e.cjs` | 同一套断言跑本地真实栈 `local-p1` | 69/69 PASS |
| `npm run api` | 产品 API（`backend/api/server.cjs`） | `127.0.0.1:8787` |

内存模式（最快路径，自带阿岚/小林演示用户）：

```bash
LLM_PROVIDER=mock REPOSITORY_DRIVER=memory ALLOW_DEV_AUTH=1 npm run api
```

本地真实栈模式：

```bash
LLM_PROVIDER=mock REPOSITORY_DRIVER=supabase \
  SUPABASE_URL=http://127.0.0.1:54321 \
  SUPABASE_SERVICE_ROLE_KEY=<本地 service_role key> \
  npm run api
```

前端（静态服务，不要用 `file://`）：

```bash
cd web && python -m http.server 8801
# http://127.0.0.1:8801/?dev=1&api=http://127.0.0.1:8787
```

`API_PORT` 可改端口；`?demo=1` 为纯离线演示；`?api=`/`?supabase=` 临时覆盖基址，不落盘。

---

## 3. E2E 架构（`backend/scripts/e2e.cjs`）

- **真实 HTTP**：把 `runtime.app.handler` 挂到 `127.0.0.1` 临时端口（`listen(0)`），不占 8787；
- **零依赖**：只用 `node:http` / `fetch` / `crypto`；
- **mock LLM**：`LLM_PROVIDER=mock`，对话与判据不依赖外部模型；
- **可注入时钟**：约会要求“开始 ≥ now+2h”，结案要求“now ≥ 开始时间”，脚本内推进时钟走完生命周期；
- **断言**：状态码 + 统一包络 + 状态机迁移 + 幂等重放 + 敏感字段零泄漏；FAIL>0 退出码 1。

### 3.1 双 driver 结果（本轮实测）

```text
$ npm run e2e
E2E driver=memory checks=69 PASS=69 FAIL=0 用时 0.4s
RESULT: PASS

$ E2E_DRIVER=supabase node backend/scripts/e2e.cjs
e2e: 已清理本轮创建的 4 个本地 auth 用户（级联业务数据）
E2E driver=supabase checks=69 PASS=69 FAIL=0 用时 7.4s
RESULT: PASS
```

两个 driver 跑**同一份 69 条断言**：

1. `/healthz`、无身份 401 `AUTH_REQUIRED`、dev 登录态、初始 onboarding 未完成；
2. onboarding：起会话 → mock 回复 → `clientMessageId` 幂等重放（回复一致）；
3. 资料确认：双用户 confirm 入池（`S5_pool_eligible`）→ `/api/me`、`/api/home` 可匹配；
4. 活跃匹配池：初始未 opt-in → A/B opt-in → 同 weekKey 幂等重放；
5. 匹配运行：admin 触发发布 1 个候选；普通用户 403；
6. 匹配可见性：双方同一 match、`awaiting_decision`、低敏投影（displayName/ageBand/city，`revealed=false`）、无 `gender/birthDate/genderPreference`、理由非空；
7. 匹配详情：双分身对话 `status=done`、3–5 轮、双方可见转录、`reasons`/`criteria` 非空、非参与者 404；
8. 双方表态：A accept 后对方 decision 不可见；B accept → `mutual_yes` + `next=date_proposals`；同 `Idempotency-Key` 返回首次快照、新 key 业务重放反映当前状态；mutual 后 `revealed=true` 可见 `heightCm/occupation`，高敏字段仍不暴露；
9. 约会：A 提 3 方案 → proposed → 提案幂等 → 提案方不能自选（403）→ B 选择 → 非提案方确认 403 → A 确认；
10. 约会结案：未开始 409/400 → 推进时钟 → 结案 200 → B 的已完成列表含该约会；
11. 反馈：A 提交 → 幂等重放（同一 feedback id）→ B 提交 → `GET /api/feedback` 只给结论（`mine` 可见、`peerSubmitted=true`、不含对方内容）；
12. 举报/拉黑：举报 → 幂等重放（同一 report id）→ 拉黑 → 幂等重放；
13. 通知：A/B 收到事件通知、未读计数可用、批量已读 200。

### 3.2 memory driver 特点与偏差

- `REPOSITORY_DRIVER=memory` + `ALLOW_DEV_AUTH=1`；每次生成随机 UUID 用户，可无限复跑、无需清理。
- **资料确认走 `backend/bootstrap/seed.cjs` 的 `seedConfirmedProfile`**（直接落仓储、等价 onboarding confirm），不依赖 12 字段聊天通关；HTTP 层仍覆盖 onboarding 起会话 + mock 回复 + 幂等重放。
- 内存仓储镜像 SQL 唯一约束/乐观锁/幂等，但**不验证 RLS 与 RPC**；RLS 只在 supabase driver 生效。

### 3.3 supabase driver 特点

- URL 优先 `SUPABASE_URL`，否则读 `local-p1/supabase/config.jsonc` 的 `api.port`；
- key 优先 `SUPABASE_SERVICE_ROLE_KEY`，否则由本地 `supabase_auth_local-p1` 容器 JWT secret 现场签发；**不打印、不落盘、不写文档**；
- host 不是 `127.0.0.1`/`localhost` 直接拒绝，防止误连云端；
- `mvp_*` 对 `auth.users` 有外键，启动时用 GoTrue admin 创建 4 个用户（A / B / admin / 非参与者），结束时删除；
- 清理顺序：先删 `mvp_matching_run`（`requested_by` 为 `set null`，不级联），再删 4 个 auth 用户，业务数据随 `on delete cascade` 清除；**审计日志 append-only，保留指向已删用户的 `actor_id`（设计如此）**。

---

## 4. 已知差异与适配（不改算法，只在边界转换）

| 差异 | 表现 | 适配位置 |
|---|---|---|
| **clock 形态** | API 用 `clock()`，仓储/引擎用 `{ now() }` | `runtime.normalizeClock`：接受函数或 `{now}`，统一成函数；E2E 注入可推进时钟 |
| **profile 扁平字段** | 仓储返回 `{ field: {status,value} }` 与 SQL 行扁平列并存 | `api/services.cjs` `normalizeOwnProfile` + 仓储 `shared.cjs` 归一化 12 字段 |
| **consent 前置** | 未同意时受保护接口 403 `CONSENT_REQUIRED`；E2E 在 confirm 前显式 `POST /api/consents` | `api/app.cjs` 鉴权链 + `engines/safety/disclosure.cjs` |
| **scope 枚举** | 约会列表的 scope 只接受 `upcoming` / `completed` / `cancelled`；旧仓储方法签名不同 | `routes/dates.cjs` `listDatesCompat`：按 scope 分派，非法值 422 |
| **缺方法兜底** | 某些 driver 未实现可选仓储方法 | `runtime` 在缺失时退回全池/跳过（如候选池 opt-in 过滤），保证旧夹具可用 |
| **配置键缺口** | 引擎读 `matching.require_dialogue`、`dialogue.max_rounds` 等，`PRODUCT_DEFAULTS` 未含 | `runtime.EXTRA_CONFIG_KEYS` + 引擎局部默认值 |
| **同步 vs 异步配置** | 引擎 `config.get()` 同步；DB `app_config` 异步快照 | `createEngineConfig` 同步视图（DB > env > 默认），启动后 `refreshConfig` 重建 |
| **seed 路径** | memory driver 的 confirm 由 `seedConfirmedProfile` 代劳 | `bootstrap/seed.cjs`；仅用于本地/测试 |
| **P1 打分核心** | `backend/matching/score.cjs` 已冻结 | `engines/matching/pair-score.cjs` 只复用、不改 |

**决策辅助（decisionSupport）配置**：追加字段，不改主流程。默认 `dialogue.decision_support_enabled=true`、`dialogue.max_inferences=3`、`dialogue.max_tradeoffs=2`（`PRODUCT_DEFAULTS`，可被 `app_config` 覆盖）；关闭或旧会话时该字段为 `null`，前端按“无决策辅助”渲染。边界见 `docs/DECISIONS.md` D5。

---

## 5. 本地栈注意事项（`local-p1`）

1. **迁移前置**：`local-p1` 需已应用 P1→P2→P3→P4；缺 `003` 时报 `PGRST205 Could not find the table 'public.mvp_match_optin'`。
2. 应用/重放迁移后必须 `notify pgrst, 'reload schema';`，否则 PostgREST 仍用旧缓存（例如旧的 `peer_projection` 闸门）。
3. `001_mvp.sql` 中 `peer_projection` 为 `DROP + CREATE`，可幂等重放；`001`/`002`/`003` 在同一库重复执行均 exit=0（仅 NOTICE）。
4. **不要整文件重跑** `p1_standalone/001_profiles.sql` 与 `p3_profile/001_profile_full.sql`：其 `create table`/`create policy` 无 `if not exists`；空库验证用一次性库（如 `p4_verify`），验证后 drop。
5. service_role key 只从本地容器 secret 现场签发，禁止写进 `.env` 提交；`web/config.local.js` 只放 anon/publishable key。
6. Docker 里 `supabase_vector_*` 偶发 `Restarting`，不影响 Kong/PostgREST/Auth 的 E2E。
7. 有 `local-p1b` 并行栈时，确认端口不冲突（默认同为 54321 的是 `local-p1`）。
8. E2E 会创建/删除真实 auth 用户；不要在共享库上跑（脚本已限制 loopback）。
9. 审计日志 append-only：测试用户删除后 `mvp_audit_log.actor_id` 保留，属预期。

---

## 6. 证据等级与仍未验证项

| 项 | 等级 | 说明 |
|---|---|---|
| 后端单测 503/503 | 已执行验证 | 本轮复跑，退出码 0 |
| 前端单测 46/46 | 已执行验证 | 本轮复跑 |
| memory E2E 69/69 | 已执行验证 | 本轮复跑，可复现 |
| 本地栈 E2E 69/69 | 已执行验证（本地 `local-p1`） | 本轮复跑，真实 JWT/RLS/RPC |
| 浏览器 QA（在线主路径 + 离线降级） | 已执行验证（同轮） | 截图见 `web/qa/`；本次未重复点按 |
| 云端 Supabase | **未验证** | 无云端密钥；本地通过 ≠ 云端通过 |
| 真实 LLM | **未验证** | 全程 mock；需 `ZHIPU_API_KEY` 等 |
| 真实内容审核 | **未接入** | 仅 mock 与厂商骨架 |
| 定时调度 | 未实现 | 仅 admin 手动触发匹配 |
| 真机 / 跨浏览器 | 未验证 | 仅桌面浏览器 |
