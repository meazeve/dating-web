# 状态基线（MVP 地基）

更新：2026-12-04
仓库：`D:\Users\pyz86\Desktop\AI产品\dating APP\gitee`
HEAD：`f7b99c6`（本轮开始时为 `5ade00b`；写作期间出现外部提交 `f7b99c6`，只含 `backend/core/constants.cjs`，**不是本 agent 执行的 git commit**）
工作区：除 `constants.cjs` 外的本轮变更均未提交；未删除文件；未连接云端；未执行 git push。
证据等级：**已执行验证** / **静态检查通过（未执行）** / **未验证** / **云端阻塞**。

> 本文件面向后续 agent：每次交付后先更新本表，再写回报。不要把“本地 memory 通过”写成“Supabase 通过”。

---

## 1. 本轮地基交付证据

| 交付 | 路径 | 证据等级 | 命令/结果 |
|---|---|---|---|
| MVP 契约 | `docs/MVP_CONTRACT.md` | 静态检查通过（文档） | 人工核对枚举/字段/接口/目录；UTF-8 |
| 决策记录 | `docs/DECISIONS.md` | 静态检查通过（文档） | 4 项决策 + 映射表 |
| 状态基线 | `docs/STATUS.md` | 本文件 | 随交付更新 |
| 共享常量 | `backend/core/constants.cjs` | **已执行验证** | `node -e "require(...)"`：12 字段、15 个 `PRODUCT_DEFAULTS`、22 个 `API_ERRORS`；`deriveAgeBand('1996-12-04', 2026-12-04)='30-34'`，`('2001-06-01')='25-29'` |
| 语法检查 | `backend/core/constants.cjs`、`backend/index.js` | **已执行验证** | `node --check` 通过 |
| 根脚本 | `package.json` | 静态检查通过 | scripts 已按契约写入；`backend/package.json` 未改 |
| 测试目录 shim | `backend/index.js` | **已执行验证** | `npm test` 退出码 0；子进程汇总 204/204 |
| 前端副本 | `web/**` | **已执行验证** | 32 个文件；`config.local.js`、`backup_pre_supabase_20261204`、`.env`、`node_modules` 均不存在 |
| 前端配置示例 | `web/config.local.example.js` | 静态检查通过 | 只有占位符，无真实 key |
| 前端说明 | `web/README.md` | 静态检查通过 | 起服务/两套 API/测试/约束 |
| 前端测试 shim | `web/tests/index.js` | **已执行验证** | `npm run test:web` 退出码 0；子进程汇总 11/11 |
| `.gitignore` | `.gitignore` | 静态检查通过 | 增加 `web/config.local.js`、`backend/**/.env`、`*.report.json`、`local-p1/`；未删除原规则 |
| 根 README | `README.md` | 静态检查通过 | 增加本轮结构、根命令、shim 说明、云端阻塞 |

### 1.1 实际测试输出摘要

```text
$ npm test
ℹ tests 204
ℹ pass 204
ℹ fail 0
✔ backend (2163.9513ms)      # shim 外层计 1 个入口，子进程汇总 204
```

```text
$ node --test "backend/**/*.test.cjs"
ℹ tests 204
ℹ pass 204
ℹ fail 0
```

```text
$ npm run test:web
ℹ tests 11
ℹ pass 11
ℹ fail 0
✔ web\tests (472.8222ms)     # shim 外层计 1 个入口，子进程汇总 11
```

```text
$ node supabase/p2_onboarding/onboarding.test.cjs
ℹ tests 10
ℹ pass 10
ℹ fail 0
```

### 1.2 为什么有测试 shim

当前 Node `v24.22.1` 执行 `node --test backend` / `node --test web/tests` 时，把目录当模块加载，直接 `MODULE_NOT_FOUND`/`bad port`，不递归发现测试。根脚本又必须保持：

```json
"test": "node --test backend",
"test:web": "node --test web/tests"
```

因此：

- `backend/index.js`：ESM，清理 `NODE_TEST*` 环境后，以子进程运行 `backend/**/*.test.cjs`，保持一文件一进程。
- `web/tests/index.js`：CJS，同样以子进程运行 `web/tests/*.test.cjs`。
- 两者都**不是业务代码**，可在 Node 修复目录发现后删除；删除后备用 glob 命令仍可用。
- CI 若解析外层 “tests 1”，请改为解析子进程汇总或使用 glob 命令。

---

## 2. 既有模块证据（本轮未复跑，来自 14 号交接与历史报告）

| 模块 | 证据等级 | 说明 |
|---|---|---|
| P1 `p1_profiles` 云端执行 | 历史已执行验证（非本轮） | 云端测试项目 `lmwtuduhxjsfqljlnabc`；19 号报告 §3 |
| P1 本地 RLS 模拟 | 历史已执行验证（非本轮） | `test_rls.sql` 干净模拟库；15 号 §6 |
| P1 本地真实 API | 历史已执行验证（非本轮） | 27/27；15 号 §5 |
| P1 邮件确认 | 历史已执行验证（非本轮） | 16/16；17 号 §3 |
| P1 双账号浏览器 | 历史已执行验证（非本轮） | 23/23；17 号 §4 |
| P1 云端前端联调 | **未验证** | 19 号 §8.3 |
| P2 `001_onboarding.sql` / `002_field_registry_seed.sql` | **静态检查通过（未执行）** | 历史 85/85；本轮未连库；迁移未在任何实例执行 |
| P2 `verify_p2_api.py` | **未验证** | 仅 dry-run；越权/幂等/准入未真实执行 |
| P2 `onboarding-api.js` 前端契约层 | **已执行验证** | 本轮复跑 10/10（无网络） |
| P3 `001_profile_full.sql` | **静态检查通过（未执行）** | 照片表/kb_qa/12 字段扩展；未在任何实例执行 |
| P3 admin 两套代码 | 历史静态/单测通过 | `backend/admin/*.cjs` 与 `*.mjs` 并存；本轮不删不改 |
| `backend/matching` 打分/worker | **已执行验证** | 含在 204 个测试内；复用 `score.cjs`，不重写 |
| `backend/llm` 配置/客户端 | **已执行验证** | 含在 204 个测试内；真实网络调用未验证 |
| KB `criteria.json`（32 判据）/`topics.json`（26 话题） | 静态检查通过 | 文件存在；未做运行时加载测试 |
| H5 原型 39 屏 / 7 屏真接 | 静态检查通过 | 来源目录计数；副本 32 文件 |

---

## 3. 环境与阻塞

| 项 | 状态 | 证据 |
|---|---|---|
| 云端 Supabase 密钥 | **云端阻塞** | `SUPABASE_URL`、`SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_SECRET_KEY`、`P1_EXPECT_PROJECT_REF` 全部 absent |
| Supabase CLI | **未安装** | `supabase: command not found` |
| Docker daemon | 可达 | `docker info` 返回 ServerVersion `29.7.2` |
| 本地 Supabase 栈 | **已可用（`local-p1`）** | Kong/PostgREST/Auth `127.0.0.1:54321`；P4 `001`/`003` 已应用到本机库；见 §9 |
| 产品 API | **已实现** | `backend/api/server.cjs`；`npm run api` 可用 |
| E2E | **已实现并通过** | `backend/scripts/e2e.cjs`；memory 69/69、本地栈 69/69（见 §8/§9） |
| 真实 LLM 网络 | **未验证** | 只有 fake fetch 单测；无真实模型调用 |
| 真实内容安全 | **未验证（未接入）** | 无服务商；只有规则 + 人工队列设计 |
| 生产部署 | 非目标 | 不涉及 |

---

## 4. 后续 lane 的开工状态

| Lane | 可否开工 | 前置 | 当前可做的验证 |
|---|---|---|---|
| A 数据层 | 可 | 读 `MVP_CONTRACT.md` §3/§10、p2 SQL、p3 SQL | memory 仓储单测；P4 SQL 静态；Docker 可用但无 CLI 时不要假装跑过 |
| B 资料收集 | 可 | 读 §4.1/§11.2；用 memory repo + fake llm | S0→S5 单测；不依赖云端/LLM |
| C 匹配/对话 | 可 | 读 §4.2/§11.3/§11.4；复用 `backend/matching/score.cjs` | 双向硬门/几何平均/3-5 轮单测 |
| D API+安全 | 可 | 读 §7/§8/§9/§12；memory driver + `ALLOW_DEV_AUTH=1` | HTTP 契约/错误码/幂等/举报/拉黑/签到单测；e2e |
| E 前端 | 可 | 读 §5/§13、`web/README.md` | 静态服务 + Auth；业务接口未就绪时显示失败/准备中，不假成功 |
| 云端联调 | **阻塞** | 用户提供环境变量并授权 | 未完成前不得写“云端已验证” |

---

## 5. 已知风险与未验证项（按优先级）

1. **P2 准入永远阻断**：`p2_field_registry.confirmed_at` 全空 + `app_config` 阈值 null；P4 必须提供 `002_demo_bootstrap.sql`，否则所有账号停在 `S5_confirmed_not_eligible`。
2. **P2 迁移未真实执行**：`for update` 加锁、部分唯一索引并发、`kb_gaps` 更新、触发器与 PostgREST 交互仍未证实。
3. **两套 admin 并存**：旧 `.cjs`/`.mjs` 都保留；产品 API 不挂载旧 admin，避免路由/权限混乱。
4. **旧 `0001_init.sql` 危险**：表名与新表冲突、策略过宽；禁止修改/部署；新表一律 `mvp_*`。
5. **H5 假跳转**：`matching` 6 秒、`date-success` 1.6 秒；前端必须删除，否则演示假成功。
6. **H5 直接读写 `p1_profiles`**：迁移期可保留 Auth/Storage，业务数据必须改走产品 API。
7. **高敏感投影**：任何新投影/通知/prompt 都必须断言不含 `birth_date/gender/gender_preference`。
8. **Node 目录测试**：依赖两个 shim；删 shim 前先确认 Node 版本或 CI 命令。
9. **云端密钥缺失**：不得猜、不得从历史文件抄、不得写进仓库。
10. **真实 LLM/内容安全**：未接入、未验证；不得在演示中声称已上线。

---

## 6. 下次更新本文件时必填

- 改了什么文件（绝对路径或仓库相对路径）。
- 跑了什么命令、真实计数、退出码。
- 证据等级；失败原因；下一步。
- 是否触碰云端/本地栈；若无，写“未连接”。
- 是否新增未验证项；是否关闭旧项。

---

## 7. 代码审查修复交付（2026-12-04 下午，5 项全部落地）

审查范围：T5 批次的 143 个未提交文件（双验证器 8 候选 → 保留 5 项）。

| 评审项 | 处理 | 证据等级 | 命令/结果 |
|---|---|---|---|
| F1 pickCriteria / nextTopic 零产出 | 新增 `backend/matching/criteria.cjs`（`.cjs` 因 backend 为 ESM）+ `criteria.test.cjs`：gate≤2、weight 降序、unknown 可表达过滤、全判过→`insufficient_info`、V<3 不进 R、确定性 | **已执行验证** | `node --test backend/matching/criteria.test.cjs` → 13/13 pass |
| F2 前端红线（web/ 33+ 文件） | `web/` 整体移到独立分支 `proto/web-2026-12-04`（commit `d4151b2`，40 files / +7793），master 工作区移除 | **已执行验证** | `git checkout proto/web-2026-12-04` 可回看；`git status` 主线无 web/ |
| F3 活跃匹配池用户入口缺失 | 新增 `supabase/p4_mvp/003_match_optin.sql`（`mvp_match_optin`，按 ISO 周隔离，service_role only）+ `POST/GET /api/matches/opt-in` + 仓储三方法（memory/supabase/dev-memory）+ 引擎候选池按本周 opt-in 过滤（仓储未实现时退回全池兼容旧夹具） | **已执行验证** | api 10/10、repositories 17/17、engines/matching 14/14 pass |
| F4 selectCriteria 缺两条规则 | `engines/dialogue/plan.cjs` 改为委托 `criteria.cjs` 同一实现，保留结构化已回答跳过与 3 条兜底；gate 上限与 unknown 标记统一 | **已执行验证** | dialogue pure-api 17/17、plan/verdict/moderator 全绿 |
| F5 两套 matching 入口 | 判定为主辅关系：`engines/matching` 为生产主引擎并复用 `score.cjs` 打分核心；`backend/matching/{run,worker}.cjs` 加“P1 已冻结”标注，README 声明不得在此扩展 | 静态检查通过（文档） | `backend/matching/README.md`、`run.cjs`、`worker.cjs` 头部 |

全量回归（修复后）：

```text
$ npm test
ℹ tests 497
ℹ pass 497
ℹ fail 0
```

新增未验证项：
1. `003_match_optin.sql` **未在任何 Supabase 实例执行**（与 001/002 相同的云端阻塞）。
2. opt-in 端点的 Supabase driver 分支**未对真实 PostgREST 验证**（仅有 memory driver 单测）。
3. 活跃匹配池过滤对旧 `backend/matching/` P1 worker 不生效（该链路已冻结，不迁移）。

---

## 8. 主链路端到端打通（2026-12-04，memory + mock LLM）

目标：`opt-in → 候选生成 → 发布 → 双方表态 → mutual_yes → 约会 → 反馈` 真实跑通。

证据等级：**已执行验证（memory 驱动 + mock LLM，非云端）**

```text
$ node backend/scripts/e2e.cjs
E2E driver=memory checks=69 PASS=69 FAIL=0
RESULT: PASS
```

本轮发现并修复的 4 个主链路缺陷：

| # | 缺陷 | 根因 | 修复 |
|---|---|---|---|
| 1 | 双方表态全部 409 `DECISION_CLOSED` | `decide` 把发布时预置的 `pending` 决策行当成"已表态" | 仅 `decision !== 'pending'` 才视为已表态（`backend/api/routes/matches.cjs`） |
| 2 | 匹配卡看不到对方（peer=null） | memory / SQL RPC 在 `match_card` 阶段强制"必须先表态" | 按产品决策改为候选卡即可见低敏投影（displayName/ageBand/city）；`after_mutual` 仍要求 mutual_yes。改动：`backend/repositories/memory/index.cjs`、`supabase/p4_mvp/001_mvp.sql` `peer_projection`、`rls_check.cjs` 断言 |
| 3 | 反馈列表缺 `peerSubmitted` | 实现未按契约返回"对方是否已反馈" | `backend/api/routes/dates.cjs` 补布尔结论（不返回对方内容） |
| 4 | 单方表态时 `next` 误报 `closed` | `decisionResult` 用二元判断 | 改为 mutual→`date_proposals` / 终态→`closed` / 其他→`null` |

配套校正：e2e 的幂等断言拆成"同 Idempotency-Key 返回首次快照"与"新 key 业务重放反映当前状态"两条，符合 HTTP 幂等语义。

回归：`npm test` → **497/497 pass**。

新增未验证项（与上节云端阻塞合并）：
1. `peer_projection` 的 SQL 改动与 `rls_check.cjs` 新断言**未在真实 Supabase 执行**。
2. `supabase_driver_smoke.cjs` 未连本地栈重跑。
3. 主链路为 memory + mock LLM 证据；**真实 LLM 对话质量未验证**（仍待智谱 key）。
4. 每周一定时调度（`matching.cadence`）尚无调度进程，仅支持 admin 手动触发。

---

## 9. M4 真实 LLM 接入（代码就绪，真实调用待密钥）

新增接线：

| 文件 | 作用 |
|---|---|
| `backend/llm/engine-llm.cjs` | 把 `backend/llm` 的 client 适配成引擎的 `llm.complete` 契约：purpose 映射（onboarding_turn→extract、dialogue.*→dialogue、reason_card→reason_card）、容错 JSON 解析（裸/围栏/带说明）、usage 统一为 snake_case |
| `backend/llm/env-file.cjs` | 零依赖 `.env` 加载（仓库根 `.env`，gitignored；process.env 优先） |
| `backend/bootstrap/runtime.cjs` | `LLM_PROVIDER` 三态：未设置→null（降级）、`mock`→mock、`zhipu`/`deepseek`/`local`→真实 provider |
| `backend/api/server.cjs` | 启动时合并仓库根 `.env`（仅本地开发） |

证据等级：**已执行验证（离线部分）**

```text
$ node --test backend/llm/engine-llm.test.cjs
ℹ tests 6  pass 6  fail 0     # purpose 映射 / JSON 解析 / 鉴权请求体 / 返回契约 / 缺密钥报错 / .env 解析

$ node backend/scripts/e2e.cjs
E2E driver=memory checks=69 PASS=69 FAIL=0     # mock 分支无回归

$ LLM_PROVIDER=zhipu（无 key）node backend/api/server.cjs
[api] 启动自检失败：[llm/config] ZHIPU_API_KEY is required to use provider "zhipu"
exit=1                                        # 缺密钥时启动即失败、不发请求

$ npm test
ℹ tests 503  pass 503  fail 0
```

**未验证（阻塞）**：真实智谱调用（health/chat）、真实对话质量、token 成本计量。
启用方式：在仓库根 `.env` 写入 `ZHIPU_API_KEY=...` 与 `LLM_PROVIDER=zhipu`，然后
`node backend/scripts/doctor.mjs --live`（健康检查）与 `LLM_PROVIDER=zhipu node backend/scripts/e2e.cjs`（全链路真实对话）。
禁止把密钥写进仓库或提交。


---

## 9. 本地真实栈端到端（2026-12-04，supabase driver + Kong/PostgREST/Auth）

证据等级：**已执行验证（本地 `local-p1` 栈，非云端）**。URL 取自 `local-p1/supabase/config.jsonc` 的 `api.port`；
service_role key 只在进程内由本地 `supabase_auth_local-p1` 容器的 JWT secret 现场签发，**未打印、未落盘、未写入本文件**。

```text
$ E2E_DRIVER=supabase node backend/scripts/e2e.cjs
e2e: 已清理本轮创建的 4 个本地 auth 用户（级联业务数据）
E2E driver=supabase checks=69 PASS=69 FAIL=0 用时 6.1s
RESULT: PASS
```

覆盖同一份 69 条断言的完整闭环：双用户资料确认 → opt-in → admin 匹配 → match_card 低敏投影 → 双方 accept →
幂等重放 → 约会提案/选择/确认/完成 → 反馈 → 举报/拉黑 → 通知。跑完按 id 删除本轮 4 个 auth 用户（A/B/admin/非参与者），
业务数据随 `on delete cascade` 清理；`mvp_matching_run` 先按 runId 删除，库内本轮残留为 0（审计行除外，见下）。

为让真实栈可跑，本轮做的三件事（都在脚本/本地库内，未改迁移文件）：

| # | 事项 | 说明 |
|---|---|---|
| 1 | `E2E_DRIVER=supabase` 自举 | 缺 env 时从 `local-p1/supabase/config.jsonc` 取 URL；key 由本地 auth 容器 JWT secret 现场签发；`127.0.0.1/localhost` 之外直接拒绝 |
| 2 | 真实鉴权用户 | `mvp_*` 对 `auth.users` 有外键，脚本用 GoTrue admin 现场创建 A/B/admin/非参与者四个用户，结束时删除 |
| 3 | 本地库补齐 | 对 `local-p1` 应用 `supabase/p4_mvp/003_match_optin.sql`，并重放 `001_mvp.sql` 中更新后的 `peer_projection`（本地库此前是旧版，仍带"需先完成表态"闸门） |

命令（只动本地库，不碰云端）：

```bash
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/p4_mvp/003_match_optin.sql
# 重放 001 中 peer_projection 一段（该段 DROP+CREATE，幂等），随后 notify pgrst, 'reload schema'
```

仍未验证项（不因本次通过而消失）：

1. **云端 Supabase**：仍未连接；本地通过 ≠ 云端通过。
2. **真实 LLM**：全链路仍是 mock LLM，对话质量/判据抽取未验证。
3. **浏览器/H5 真机**：未跑真实浏览器 E2E（Selenium/Playwright 均未接入）。
4. 审计日志为 append-only：删测试用户后 `mvp_audit_log` 会保留指向已删用户的 `actor_id`（设计如此，见 `001_mvp.sql` §392 注释），未清理。



