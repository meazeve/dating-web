# dating-web

> **目标是网站（Web）**：每个用户一个 AI 分身，分身之间先按至少 9 轮互聊（红娘监测、必要时介入）；真人看到结果（双向分数 + 理由卡）后**各自决定见不见**；双方都愿意见面（`mutual_yes`）后，由**真人**提供 3–5 个时间地点，对方选择、提案方确认。AI 只做决策辅助：不自主决定见面，也不自动锁定约会。
>
> 对标参考：Ditto（Result as a Service，每周三位匹配，匹配→赴约约 20%，配对率 69%）。
>
> 交付形态：H5 网站（`web/`）。**当前实现是零依赖原生 JS + 静态服务**（无构建步骤），`uni-app` 方案保留为后续可选项，本轮未落地。

## 项目状态（2026-12-04，端到端 MVP 可本地运行；生产已上线）

仓库已从”准备阶段”进入**可本地运行的端到端 MVP**，并已部署上线至 commit `7fa6929`（生产 `60.205.221.103`）：数据层 → 资料收集 → 匹配/分身对话 → API/安全 → H5 主路径，五段已串成一条可复跑的链路。
**未接入**：真实内容安全厂商、短信/微信登录、支付、推送、实名认证、备案与生产部署（生产部署已完成，LLM 用真实 zhipu，详见下）。

| 层 | 当前状态 | 证据 |
|---|---|---|
| 数据层 | 本地真实栈可用（`local-p1`），云端阻塞 | 18 张 `mvp_*` 表（`001` 17 张 + `003` opt-in），RLS 17 表 32 策略；空库全顺序 6/6 迁移 exit=0 |
| 资料收集 | 对话式 S0→S5 可用（mock LLM 或真实 provider） | 12 字段抽取/确认/入池；`mvp_*` 落库；单测覆盖 |
| 匹配 / AI | 双向打分 + 至少 9 轮分身对话（红娘监测）+ 理由卡 | E2E 69 条断言双 driver 通过 |
| API / 安全 | 约 40 个 HTTP 端点；鉴权/幂等/限流/审计/举报/拉黑/封禁 | `npm test` 503/503 |
| H5 | 主路径接产品 API；离线不白屏 | `npm run test:web` 46/46 + 浏览器 QA |

本轮实测（同一台机器、同一天复跑）：

```text
npm test                                    503/503 pass
npm run test:web                            46/46  pass
npm run e2e                                 69/69  PASS（memory driver）
E2E_DRIVER=supabase npm run e2e             69/69  PASS（本地 local-p1 真实栈）
```

> 旧文档中的 204/204、497/497、11/11 是更早轮次的数字，已过时；以本节为准。测试数字会随新增用例变化，复跑命令见下。

## 目录结构

```text
gitee/
├── web/                       H5 站点（零依赖原生 JS；含 tests/、qa/ 截图）
├── backend/
│   ├── api/                   产品 HTTP API（server.cjs + routes/ + 鉴权/幂等/限流/投影）
│   ├── bootstrap/runtime.cjs  组合根：repositories + 四个引擎 + createApp
│   ├── repositories/          数据层（memory / supabase 两个 driver）
│   ├── engines/               onboarding / matching / dialogue / safety
│   ├── llm/                   LLM 客户端（mock / zhipu / deepseek / local）
│   ├── matching/              P1 打分核心 score.cjs（已冻结，只复用不改）
│   ├── core/constants.cjs     枚举 + 12 字段 + 默认配置 + 错误码
│   └── scripts/e2e.cjs        端到端脚本（memory / supabase 双 driver）
├── supabase/
│   ├── p1_standalone/         P1 账号与资料
│   ├── p2_onboarding/         P2 引导与字段登记
│   ├── p3_profile/            P3 完整资料/照片
│   ├── p4_mvp/                P4 MVP 18 张表 + demo bootstrap + RLS/冒烟脚本
│   └── migrations/0001_init.sql   旧草稿，禁止部署
├── docs/                      契约 / 决策 / 状态 / 集成 / 算法 / 筛选清单
├── kb/                        判据 32 + 话题 26 + QA 100（分身知识边界）
├── local-p1/                  本地 Supabase 隔离栈（gitignored，不入库）
└── package.json               根脚本（private, commonjs, 零依赖）
```

## 一键运行

### 终端 1：本地 Supabase（仅 `REPOSITORY_DRIVER=supabase` 需要）

```bash
# 本机已有 local-p1 栈时无需重复启动；确认 54321 可达即可
supabase start -x edge-runtime,imgproxy

# 已启动的 local-p1 栈上按顺序应用 P4 迁移
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/p4_mvp/001_mvp.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/p4_mvp/002_demo_bootstrap.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/p4_mvp/003_match_optin.sql
```

### 终端 2：产品 API（默认 `127.0.0.1:8787`）

```bash
# 最省事：内存 + mock LLM + 回环调试身份（自带阿岚/小林两个演示用户）
LLM_PROVIDER=mock REPOSITORY_DRIVER=memory ALLOW_DEV_AUTH=1 npm run api

# 或接本地真实栈（需要终端 1）
LLM_PROVIDER=mock REPOSITORY_DRIVER=supabase SUPABASE_URL=http://127.0.0.1:54321 \
  SUPABASE_SERVICE_ROLE_KEY=<本地栈 service_role key> npm run api
```

端口被占用时用 `API_PORT=8788`；`ALLOW_DEV_AUTH=1` 只在回环地址 + `NODE_ENV!=production` 生效。

### 终端 3：H5 静态服务（不要用 `file://` 打开）

```bash
cd web && python -m http.server 8801
# http://127.0.0.1:8801/?dev=1&api=http://127.0.0.1:8787
```

- `?dev=1`：开发者身份（本地 loopback + `ALLOW_DEV_AUTH=1`），直接进首页。
- `?demo=1`：离线演示，只渲染原型样例数据，不请求 Supabase / API。
- `?api=`：覆盖产品 API 基址；`?supabase=`：覆盖 Auth URL。
- 不配 `config.local.js` 时，浏览器控制台会有 1 个 `config.local.js` 404，属预期（可选覆盖层，gitignored）。

### 测试与 E2E

```bash
npm test                                  # 后端全量（503/503）
npm run test:web                          # 前端纯函数（46/46）
npm run e2e                               # 双用户闭环，memory driver（69/69）
E2E_DRIVER=supabase node backend/scripts/e2e.cjs   # 同一套断言跑本地栈（69/69）
```

E2E 每次运行自建用户、结束自删（审计日志 append-only 除外）；不需要手工清库。

## 真实 / Mock / 未接入

| 能力 | 状态 | 说明 |
|---|---|---|
| 年龄门、条款同意、举报/拉黑/封禁、签到、通知、删除请求 | **真实实现** | 规则与状态机在服务端与数据层落地，E2E 覆盖 |
| 资料收集、双向打分、分身对话、理由卡 | **真实实现（引擎）** | 算法与状态机真实；LLM 调用当前为 mock |
| 数据层 memory driver | 真实实现 | 纯内存，单测与 e2e 默认 |
| 数据层 supabase driver | 真实实现（本地栈 + 生产已部署） | Kong/PostgREST/Auth 真实 JWT + RLS；生产 `60.205.221.103` 已上线 |
| LLM（抽取/对话/理由） | **真实 zhipu（生产存活）** | 生产已接入真实 zhipu；后端超时 20s/30s、前端慢接口 45s、全局 15s。无需密钥仍可用 `LLM_PROVIDER=mock` 本地跑 |
| 内容审核 | **Mock** | `CONTENT_MODERATION_PROVIDER=mock`；腾讯/阿里适配器未接真实凭证 |
| 短信 / 微信登录 | **未接入** | 当前仅 Supabase 邮箱密码；注册即登录（Confirm email 已关）。三种验证模式见 `docs/注册与邮箱验证.md` |
| 实名认证 / 支付 / 推送 / ICP 备案 | **未接入** | 非本轮 MVP 范围 |
| 云端 Supabase | **已部署上线** | 生产 `60.205.221.103` 已部署至 `7fa6929`；Confirm email 已关闭（注册即登录） |

## 核心结论（已定）

设计稿（23 页，`qny.luckyblank.cn/match/v1.0`）交付的是"壳"，护城河在"匹配中"loading 页背后。**壳可外包，引擎自己主导。**

五层流水线：

```
L0 硬过滤(SQL) → L1 画像抽取(LLM 一次) → L2 语义粗筛(top-K)
              → L3 分身对话(至少 9 轮, 最贵) → L4 结果合成
```

- **双向打分**是唯一护城河：`A→B` 与 `B→A` 各算一次，几何平均合并；一方无感就把分数拉低。
- 软条件（如"喜欢宠物"）不进 L0 硬筛，而是作为 L3 分身对话的触发点。
- **决策边界**：AI 只做辅助（分数、理由卡、`decisionSupport` 推断与权衡）；见不见由双方各自 `accept/decline`，时间地点由真人提案 3–5 个、对方选择、提案方确认。系统不替用户表态、不自动锁定约会。
- 保留审核 / 举报 / 封禁三件套；付费 / 收费模式本轮不做。
- 当前 L2 为**冷启动退化版**：标签 Jaccard + 分档字段相似度 + 置信权重，不依赖 embedding 与向量库。

## 技术栈

| 层 | 选型（实际落地） |
|---|---|
| 前端 | 原生 JS（UMD）+ CSS，静态服务；`web/` 无构建、无 npm 依赖 |
| 后端 | Node 24 内置 `node:http` / `fetch` / `node:test`，**零第三方依赖**，CommonJS |
| 数据 | Supabase（Postgres 15 + RLS + Storage + Auth）；P4 表一律 `mvp_*` |
| 算法 | 纯函数引擎（门控 / 相似度 / 双向分数 / 对话编排），LLM 走可替换客户端 |
| LLM | `LLM_PROVIDER`：未设置=降级、`mock`=确定性、`zhipu`/`deepseek`/`local`=真实 |

> 规划期的 uni-app（Vue3 + TS + Vite）与 LangGraph.js 本轮**未使用**；如后续要出小程序/App 再评估。

## 文档

| 文档 | 内容 |
|---|---|
| [MVP 契约](MVP_CONTRACT.md) | 施工唯一依据：范围、目录归属、枚举、12 字段与隐私投影、默认配置、HTTP API、仓储/引擎接口、测试与证据等级 |
| [决策记录](agent协作/05_跨Agent知识复用/docs/DECISIONS.md) | 5 项地基决策与理由（12 字段、敏感投影、准入阈值、表命名、决策辅助边界） |
| [状态基线](STATUS.md) | 证据表：已执行验证 / 静态检查 / 未验证 / 云端阻塞，按轮更新 |
| [集成说明](INTEGRATION.md) | 组合根、启动命令、双 driver E2E、已知差异、本地栈注意事项 |
| [双向匹配打分算法设计](agent协作/05_跨Agent知识复用/docs/双向匹配打分算法设计.md) | 门控 / 画像匹配 / 对话验证三层打分 |
| [筛选清单与提示词](筛选清单与提示词.md) | 44 个开源项三档审计 + 六套提示词 |
| [数据层说明](supabase/README.md) | 本地启动、RLS 验证用例、字段与算法对齐 |
| [前端说明](web/README.md) | 页面 ↔ 接口映射、起服务、配置与约束 |

## 历史记录（不可直接部署）

- `supabase/migrations/0001_init.sql` 是早期十表草稿，**禁止修改/部署**；真实数据层是 `p1_standalone` + `p2_onboarding` + `p3_profile` + `p4_mvp`。
- 旧 `backend/matching/{run,worker}.cjs` 为 P1 链路，已标注冻结；生产主引擎在 `backend/engines/matching`。
- 两套 admin（`.cjs` / `.mjs`）并存，产品 API 不挂载旧 admin。
- 原型 6 秒（`matching`）与 1.6 秒（`date-success`）假跳转已删除。

## 本地操作

```bash
# 状态 / 提交
git status
git add -A
git commit -m "docs: 说明同步远端"

# 推送：origin = Gitee，github = GitHub（两个远端同时存在，本仓库未执行过 push）
git push origin master
git push github master
```

未纳入仓库的本地内容：`local-p1/`（本地 Supabase 隔离栈配置与验证脚本）、`web/config.local.js`（本地覆盖层）、`backend/**/.env`、仓库根 `.env`；均已在 `.gitignore`。

## 生产部署（已上线）

生产 `60.205.221.103` 已部署至 commit `7fa6929`（2026-12-04）。云端 Supabase 已接入，LLM 为真实 zhipu；后端 LLM 超时 20s/30s，前端慢接口 45s、全局 15s。禁止把真实密钥写进仓库；本地如需离线跑，用 `LLM_PROVIDER=mock REPOSITORY_DRIVER=memory` 即可，无需任何密钥。
