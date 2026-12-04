# 状态基线（端到端 MVP）

更新：2026-12-04（本轮：文档收口 + 三项复跑）
仓库：`D:\Users\pyz86\Desktop\AI产品\dating APP\gitee`
分支：`master`；HEAD 以 `git log -1` 为准（本轮未 commit / 未 push / 未连云端）
工作区：`web/` 整体、`docs/INTEGRATION.md` 未跟踪；`backend/scripts/e2e.cjs`、`package.json` 有未提交改动。本轮不删除文件，不 revert 其他 agent 的提交。

证据四档（本文件全文只用这四档）：

| 档位 | 含义 |
|---|---|
| **已执行验证** | 本机真实执行过命令/浏览器，有计数或截图 |
| **静态检查通过（未执行）** | 只做了语法/结构/人工核对，未运行 |
| **未验证** | 代码存在但没有任何运行证据 |
| **云端阻塞** | 缺少密钥或外部账号，当前无法验证 |

> 面向后续 agent：每次交付先更新 §1 表，再写回报。不要把“memory driver 通过”写成“Supabase 通过”，不要把“本地栈通过”写成“云端通过”。

---

## 1. 本轮复跑证据（2026-12-04，命令 + 真实计数）

| 项 | 命令 | 结果（本轮实测） | 等级 |
|---|---|---|---|
| 后端全量单测 | `npm test` | **503 / 503 pass，fail 0**，duration ≈ 4.6s | 已执行验证 |
| 前端纯函数单测 | `npm run test:web` | **46 / 46 pass，fail 0**，duration ≈ 0.56s | 已执行验证 |
| E2E（memory） | `npm run e2e` | `driver=memory checks=69 PASS=69 FAIL=0`，RESULT: PASS，0.4s | 已执行验证 |
| E2E（本地真实栈） | `E2E_DRIVER=supabase node backend/scripts/e2e.cjs` | `driver=supabase checks=69 PASS=69 FAIL=0`，RESULT: PASS，7.4s；自建 4 个 auth 用户并自删 | 已执行验证（本地 `local-p1`，非云端） |
| 密钥扫描 | `grep -rInE` 扫描 `sb_secret_` / `sk-` 长串 / `eyJhbGciOi`（排除 `.git`、`node_modules`、`local-p1`） | 仅命中 3 处**测试夹具/正则**：`backend/scripts/selftest.mjs` 的 `sk-xxxx…` 占位、`backend/llm/public-error.test.cjs` 的 `sk-live-abcdef123456` 演示串、`supabase/p3_admin/verify_p3_static.py` 的扫描正则；无 `sb_secret_`、无真实 JWT、无真实 `sk-` 入库 | 已执行验证 |

> 注意：本轮实际为 **503**，不是旧文档的 497/204；差异来自 M4 LLM 接入新增 6 个用例与后续累积。**以复跑为准。**

### 1.1 浏览器 QA（同轮执行，本轮未重复点按）

| 场景 | 结果 | 等级 |
|---|---|---|
| `http://127.0.0.1:8801/?dev=1&api=http://127.0.0.1:8788` 首页 | 显示演示用户“阿岚”，未白屏 | 已执行验证（同轮浏览器 QA） |
| 匹配结果 | “小林 / 30-34 / 上海”；3 条文字理由，无 `[object Object]` | 已执行验证（同上） |
| 约会页 | 显示已选方案，可确认 | 已执行验证（同上） |
| 安全签到 | 成功 | 已执行验证（同上） |
| 通知 | 5 条 | 已执行验证（同上） |
| 安全中心 | 含举报/拉黑/签到/紧急联系人 | 已执行验证（同上） |
| 分身对话 | 5 轮 + 结论 | 已执行验证（同上） |
| 控制台 | 仅 1 个预期 404（`config.local.js`，gitignored 可选覆盖层） | 已执行验证（同上） |

浏览器 QA 为同一交付轮的实测记录；本次文档收口**只复跑了三条命令**，未再操作浏览器。

### 1.2 离线降级（API 未启动）

| 模式 | 结果 | 截图 |
|---|---|---|
| `?demo=1` | 不白屏，提示“离线演示模式”，页面为样例数据 | `web/qa/01a-offline-demo.png` |
| `?dev=1`（API 未启动） | 不白屏，提示“网络不可用 / 前端回退演示数据” | `web/qa/01b-offline-dev.png` |

等级：**已执行验证**（截图在仓库 `web/qa/`）。

---

## 2. 本轮完成度（按 Lane，证据口径）

| Lane | 交付 | 证据 |
|---|---|---|
| A 数据层 | `p4_mvp/001_mvp.sql`（17 表 + RLS + RPC + 触发器）、`002_demo_bootstrap.sql`、`003_match_optin.sql`（第 18 表）；memory / supabase 双 driver 仓储 | 空库全顺序 6/6 迁移 exit=0；`local-p1` 业务库重复执行幂等；仓储单测 16 用例/103 断言；E2E supabase 69/69 |
| B 资料收集 | 对话式 S0→S5 状态机、12 字段抽取、确认入池、准入判定 | onboarding 引擎单测；E2E 覆盖起会话/回复/幂等/confirm |
| C 匹配 / 分身对话 | 门控 + 相似度 + 双向分数（复用 `backend/matching/score.cjs`）、3–5 轮对话、理由卡、32 判据 / 26 话题 / 100 QA | 引擎单测；E2E 断言对话 done、轮数 3–5、理由非空 |
| D API + 安全 | 约 40 个端点；鉴权（Bearer / 回环 dev）、幂等键、限流、统一错误码 22 个、审计、举报/拉黑/封禁/签到/通知/删除请求 | 503 个后端测试；E2E 覆盖全部主链路与安全写接口 |
| E 前端 | `web/` 36 页；主路径 20+ 页接真实 API；加载/空/错/离线四态；删除假跳转；轮询 | 46/46 单测；浏览器 QA；离线截图 |

### 2.1 决策辅助 decisionSupport（已实现；memory 回归通过）

边界见 `docs/DECISIONS.md` D5、字段见 `docs/MVP_CONTRACT.md` §11.4.1：**只追加推断与权衡，不改评分、不改 accept/decline、不锁约、不覆盖 L0 硬门**。

| 项 | 状态 | 证据 |
|---|---|---|
| 契约与数据形状 | 已定并实现 | `docs/MVP_CONTRACT.md` §11.4.1、`docs/DECISIONS.md` D5 |
| 后端生成 / API viewer 过滤 | **已验证** | 后端 538/538；真实 API A 只拿到 `subject='b'`、B 只拿到 `subject='a'`；高敏感条目标 `human_review_only` |
| web 渲染 | **已验证（DOM 级）** | web 55/55；浏览器打开 A/B 推荐页均渲染“AI 的额外观察”、免责声明、证据原文与权衡提示；截图因 in-app 浏览器无可见 surface 未捕获 |
| E2E 不回归 | **memory 通过；Supabase 待环境** | `npm run e2e` 74/74（memory）；Supabase 栈未起且 `.env` 缺失，本轮未复跑 |

回归清单与结果：

1. 单元测试：推断形状、`notFact` 恒真、`evidence` 非空、`max_inferences=3` / `max_tradeoffs=2` 上限、敏感性映射；`npm test` 538/538、`npm run test:web` 55/55。
2. API viewer 过滤：A 只拿到关于 B 的推断（反之亦然）；高敏感条目下发给判断方并标 `human_review_only`，不进入被推断者视图、不写 `score` / `reasons`；旧会话/关闭开关为 `null`。
3. web 渲染：有 `decisionSupport` 时展示免责声明与证据原文；为 `null` 时不白屏、不显示空卡（单测覆盖）。
4. E2E 不回归：memory `npm run e2e` 74/74；`E2E_DRIVER=supabase` 未复跑（Docker 栈未起、`.env` 缺失），不计入已通过证据。


---

## 3. 真实实现 / Mock / 未接入（当前口径）

### 3.1 真实实现（有执行证据）

| 能力 | 说明 |
|---|---|
| 年龄门 | `engines/safety/age.cjs`，注册/确认时按 `birth_date` 判成年，未成年人拒绝 |
| 条款同意 | `mvp_consent`，同一 user+type 只保留最新有效；未同意受保护接口 403 `CONSENT_REQUIRED` |
| 举报 / 拉黑 / 封禁 | `mvp_report` / `mvp_block` / `mvp_ban`；去重、拉黑取消活跃匹配、封禁最多一条 active、跨用户不可标记 |
| 安全签到 | `mvp_date_checkin` + 引导文案；E2E 与浏览器均验证 |
| 通知 | `mvp_notification`，未读计数、批量已读、payload 脱敏 |
| 删除请求 | `DELETE /api/me` 进入 30 天宽限，期间登录态失效、可撤销 |
| 资料投影 | `peer_projection`：`match_card` 仅 displayName/ageBand/city；`birth_date`/`gender`/`gender_preference` 永不下发同伴 |
| 双向打分 / 对话状态机 / 幂等 / 限流 / 审计 | 纯函数与服务端实现，单测 + E2E 覆盖 |

### 3.2 仍为 Mock

| 能力 | 现状 | 开关/位置 |
|---|---|---|
| LLM 抽取 / 分身对话 / 理由卡生成 | 只跑通 `mock`（确定性回复）；真实 provider 代码就绪但**未调用** | `LLM_PROVIDER`（`mock` / `zhipu` / `deepseek` / `local`） |
| 内容审核 | 规则 + 人工队列 + 厂商适配器骨架；真实凭证未接 | `CONTENT_MODERATION_PROVIDER`（`mock` / `tencent` / `aliyun`） |
| 前端演示页 | `gender` / `profile-input` / `photos` / `demo` 等仍用样例数据，挂“演示数据”角标 | `web/real-flow.js` `MOCK_ONLY` |

### 3.3 未接入 / 未验证

| 项 | 档位 |
|---|---|
| 云端 Supabase（任何 DDL / RLS / RPC 云端执行） | **云端阻塞**（无密钥） |
| 真实 LLM 付费调用（health/chat、对话质量、token 成本） | **未验证**（无 key） |
| 真实内容安全厂商 | **未验证（未接入）** |
| 短信登录 / 微信登录 | 未接入 |
| 实名认证 / 支付 / 推送 | 未接入（非本轮范围） |
| ICP 备案 / 类目 / 生产部署 / CI-CD | 未做 |
| 真机（iOS/Android H5）测试 | 未做；仅桌面浏览器 |
| 每周一定时匹配调度 | 未实现（仅 admin 手动触发 `POST /api/matching/run`） |
| 照片 Storage 真实上传 | 部分：走 Supabase Storage 配置，未做端到端浏览器验证 |

---

## 4. 历史证据（前几轮，保留追溯）

### 4.1 地基轮（旧数字，已过时）

| 项 | 当时结果 | 现状 |
|---|---|---|
| `npm test` | 204/204（shim 外层记 1 入口） | 已被 503/503 取代 |
| `npm run test:web` | 11/11 | 已被 46/46 取代 |
| `node supabase/p2_onboarding/onboarding.test.cjs` | 10/10 | 仍成立，已并入 503 |
| 测试 shim | `backend/index.js`、`web/tests/index.js` | 根 `package.json` 已改为 glob 命令，shim 仍保留可用 |

> Node v24 对 `node --test <目录>` 不做目录发现，因此脚本使用 `node --test "backend/**/*.test.cjs"`（带引号）。

### 4.2 代码审查 5 项修复（T5 轮）

F1 判据选择零产出 → `backend/matching/criteria.cjs`；F2 前端红线 → `web/` 隔离到 `proto/web-2026-12-04` 分支（后来以未跟踪目录回到工作区）；F3 opt-in → `003_match_optin.sql` + `/api/matches/opt-in`；F4 selectCriteria 统一委托；F5 两套 matching 判定主辅关系（`backend/matching/*` 冻结）。
当时全量 `npm test` 497/497（现为 503/503）。

### 4.3 主链路 E2E 打通轮

`node backend/scripts/e2e.cjs` → 69/69 PASS（memory + mock LLM）。修复 4 个真实缺陷：

| # | 缺陷 | 修复点 |
|---|---|---|
| 1 | 双方表态全部 409 `DECISION_CLOSED` | `decide` 仅把 `decision !== 'pending'` 视为已表态 |
| 2 | 匹配卡 peer=null | 候选卡即可见低敏投影；`after_mutual` 仍要求 mutual_yes |
| 3 | 反馈列表缺 `peerSubmitted` | `dates.cjs` 补布尔结论，不返回对方内容 |
| 4 | 单方表态误报 `closed` | `decisionResult` 三态：mutual / 终态 / null |

### 4.4 M4 真实 LLM 接线（代码就绪）

`backend/llm/engine-llm.cjs`（purpose 映射 / 容错 JSON / usage 归一）、`env-file.cjs`（根 `.env`，gitignored）、`runtime.cjs`（`LLM_PROVIDER` 三态）、`server.cjs`（本地合并 `.env`）。
证据：`engine-llm.test.cjs` 6/6；无 key 时 `LLM_PROVIDER=zhipu` 启动即失败、不发请求。

### 4.5 本地真实栈 E2E（supabase driver）

`local-p1`（Kong/PostgREST/Auth 54321）。URL 取 `local-p1/supabase/config.jsonc` 的 `api.port`；service_role JWT 由本地 auth 容器 secret 现场签发，未打印/未落盘。host 非 `127.0.0.1`/`localhost` 直接拒绝。本轮复跑仍为 69/69。

---

## 5. 环境与阻塞

| 项 | 状态 | 证据 |
|---|---|---|
| 云端 Supabase 密钥 | **云端阻塞** | `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SECRET_KEY` 均 absent |
| 仓库根 `.env` / `backend/.env` | 不存在 | 因此真实 LLM 无法启动 |
| Supabase CLI | 未安装 | `supabase: command not found`；本地栈靠既有容器 |
| Docker | 可用 | 本地 `local-p1` / `local-p1b` 容器在跑 |
| 本地 Supabase 栈 | 已可用 | 54321 Kong/PostgREST/Auth；P4 `001`/`002`/`003` 已应用 |
| 产品 API | 已实现 | `backend/api/server.cjs`；`npm run api` 可用，默认 8787 |
| E2E | 已实现并通过 | memory 69/69、supabase 69/69（本轮） |
| 真实 LLM / 内容安全 | 未验证 | 无 key / 无厂商凭证 |

---

## 6. 已知风险与未验证项（按优先级）

1. **云端从未验证**：本地栈通过不等于云端通过；P4 迁移在云端项目上的执行顺序/权限/RLS 仍未知。
2. **真实 LLM 质量未知**：mock 只证明契约与状态机；判据抽取正确率、对话自然度、3–5 轮收敛、成本均未测。
3. **内容审核为 mock**：上线前必须接真实厂商，否则违规内容无兜底。
4. **合规缺口**：ICP 备案、类目、个人信息保护影响评估、未成年人保护、敏感信息（性取向/婚恋）处理规范均未落地。
5. **审计日志 append-only**：删测试用户后 `mvp_audit_log` 保留指向已删用户的 `actor_id`（设计如此），测试库会累积。
6. **两套 admin 并存**：旧 `.cjs`/`.mjs` 未删；产品 API 不挂载旧 admin。
7. **旧 `0001_init.sql` 危险**：表名冲突、策略过宽；禁止部署。
8. **照片/Storage 未端到端验证**：前端只接了配置，未跑真实上传。
9. **定时调度缺失**：`matching.cadence` 无调度进程。
10. **测试 shim**：删 shim 前先确认 Node 版本或 CI 命令。
11. **前端离线性**：离线时展示样例数据（含人物），演示前需说明“非真实用户”。

---

## 7. 下次更新本文件时必填

- 改了什么文件（仓库相对路径）。
- 跑了什么命令、真实计数、退出码。
- 证据四档归类；失败原因；下一步。
- 是否触碰云端/本地栈；若无，写“未连接”。
- 新增/关闭了哪些未验证项。
- 更新后与旧数字冲突时，明确写“旧值作废”。
