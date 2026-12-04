# 产品 HTTP API（Lane D）

契约：`docs/MVP_CONTRACT.md` §6 / §7 / §8 / §9 / §11 / §12。
技术约束：Node 内置 `node:http` + 内置 `fetch`，**零第三方依赖**，CommonJS（`.cjs`）。

## 启动

```bash
# 纯内存模式（无数据库、无模型、无云依赖；默认端口 8787）
REPOSITORY_DRIVER=memory node backend/api/server.cjs

# 内存模式 + 本地调试身份（只允许回环地址 + x-dev-user-id）
REPOSITORY_DRIVER=memory ALLOW_DEV_AUTH=1 node backend/api/server.cjs

# 接入真实 Supabase 仓储（需要 Lane A 的 backend/repositories）
REPOSITORY_DRIVER=supabase node backend/api/server.cjs
```

启动成功后：

```bash
curl -s http://127.0.0.1:8787/healthz
# {"ok":true,"data":{"status":"ok","version":"0.1.0","time":"...","driver":"memory",...},"error":null,"requestId":"..."}
```

优雅退出：向进程发送 SIGINT；服务关闭 HTTP 监听后以退出码 0 退出。
（Windows 下外部投递 SIGTERM 不可靠，本地请用 Ctrl+C / SIGINT；Linux/容器内 SIGTERM 正常。）

内存模式默认自带 2 个演示用户（`SEED_DEMO=0` 可关闭），并写入资料、条款授权与欢迎通知：

| 用户 | `x-dev-user-id` |
| --- | --- |
| 阿岚（female） | `11111111-1111-4111-8111-111111111111` |
| 小林（male） | `22222222-2222-4222-8222-222222222222` |

## 环境变量（只列名称，不含值）

| 名称 | 说明 |
| --- | --- |
| `API_HOST` | 监听地址，默认 `127.0.0.1` |
| `API_PORT` / `PORT` | 监听端口，默认 `8787` |
| `NODE_ENV` | `production` 时禁止 `ALLOW_DEV_AUTH=1` |
| `REPOSITORY_DRIVER` | `memory`（默认）或 `supabase` |
| `SUPABASE_URL` | Supabase 项目 URL；缺失时受保护接口一律 401 |
| `SUPABASE_ANON_KEY` | 校验 Bearer token 用的匿名 key（仅服务端读取，不落日志） |
| `SUPABASE_SERVICE_ROLE_KEY` | 仅 `REPOSITORY_DRIVER=supabase` 时必需；绝不下发前端 |
| `ALLOW_DEV_AUTH` | `1` 开启回环地址调试身份（生产环境会被启动自检拒绝） |
| `CORS_ORIGINS` | 逗号分隔的额外来源白名单 |
| `CONTENT_MODERATION_PROVIDER` | `mock`（默认）/ `tencent` / `aliyun` |
| `SEED_DEMO` | `0` 关闭内存模式演示数据 |
| `APP_CONFIG_<KEY>` | 覆盖 `app_config` 单项默认值（JSON 字面量），如 `APP_CONFIG_MATCHING_WEEKLY_QUOTA` |

## 认证与安全边界

- **正式认证**：`Authorization: Bearer <supabase access token>`，服务端调用 Supabase `GET /auth/v1/user` 校验；token 只做 60 秒内存缓存，不写日志、不落盘。
- **调试认证**：仅当 `ALLOW_DEV_AUTH=1`、`NODE_ENV !== 'production'`、来源为回环地址且携带 UUID 形式的 `x-dev-user-id` 时生效；角色可用 `x-dev-role` 覆盖，仅用于本地验证 admin/ops 接口。
- 所有响应 `Cache-Control: no-store`；统一信封 `{ ok, data, error: { code, message }, requestId }`。
- 请求体上限 64 KiB（超出 413 `PAYLOAD_TOO_LARGE`）；只接受 JSON。
- CORS：默认白名单 `http://localhost` / `http://127.0.0.1` 的 5173、8801、8080（另有 8000、8787），其它来源不返回 CORS 头；写接口支持预检。
- 限流：进程内滑动窗口（onboarding messages 20/分钟/用户、写接口 60/分钟、认证失败 30/5 分钟/IP、matching run 5/小时），超限 429 `RATE_LIMITED`。
- 幂等：`Idempotency-Key` + 请求指纹（method + path + body 的 sha256）；同键同体重放，同键不同体 409 `IDEMPOTENCY_CONFLICT`。
- 错误归一：未知异常一律 500 `INTERNAL`，不返回 SQL、堆栈、token、聊天原文、`birth_date`、`gender`；`details` 只保留字段名/计数等非敏感信息。
- 资料投影：对他人只返回 12 个白名单字段 + 派生 `ageBand`；高敏字段（`birth_date`、`gender`、`gender_preference`、`expect_text` 等）永不下发同伴。
- 审计：同意、举报、封禁、拉黑、约会签到、紧急联系人、账号删除等写审计日志；日志不含正文与密钥。
- 账号删除：`DELETE /api/me` 进入 30 天宽限期，期间登录态失效、可撤销；到期由后台清除。

## 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| `AUTH_REQUIRED` | 401 | 缺少凭证 |
| `AUTH_INVALID` | 401 | 凭证无效/过期 |
| `FORBIDDEN` | 403 | 无权访问（含角色不足） |
| `CONSENT_REQUIRED` | 403 | 缺少必要授权 |
| `BLOCKED_PAIR` | 403 | 双方存在拉黑关系 |
| `NOT_FOUND` | 404 | 资源不存在 |
| `METHOD_NOT_ALLOWED` | 405 | 方法不允许 |
| `CONFLICT` | 409 | 状态冲突 |
| `IDEMPOTENCY_CONFLICT` | 409 | 幂等键被用于不同请求 |
| `STATE_INVALID` | 409 | 当前状态不允许该操作 |
| `MATCH_NOT_ACTIVE` | 409 | 匹配不在可操作状态 |
| `DECISION_CLOSED` | 409 | 已结束或已表态 |
| `ADMISSION_BLOCKED` | 409 | 不满足入池条件 |
| `PROFILE_INCOMPLETE` | 409 | 资料未完成 |
| `PAYLOAD_TOO_LARGE` | 413 | 请求体过大 |
| `VALIDATION_ERROR` | 422 | 参数不合法 |
| `DATE_INVALID` | 422 | 约会方案不合法 |
| `RATE_LIMITED` | 429 | 请求过于频繁 |
| `NOT_IMPLEMENTED` | 501 | 能力未接入（如未配置 LLM） |
| `UPSTREAM_LLM` | 502 | 模型服务不可用 |
| `UPSTREAM_DB` | 503 | 数据服务不可用 |
| `INTERNAL` | 500 | 服务内部错误 |

## 接口清单（§9）

`GET /healthz`、`GET /api/config`、`GET|DELETE /api/me`、`GET|PUT /api/profile`、
`POST /api/consents`、`GET|POST /api/notifications`、
`POST /api/onboarding/sessions`、`GET /api/onboarding/sessions/:id`、
`POST /api/onboarding/sessions/:id/messages`、`POST /api/onboarding/sessions/:id/confirm`、
`GET /api/home`、`POST /api/matching/run`（admin/ops）、`GET /api/matches/current`、
`GET /api/matches`、`GET /api/matches/:id`、`POST /api/matches/:id/decision`、
`POST /api/matches/:id/dates/proposals`、`GET /api/dates`、`GET /api/dates/:id`、
`POST /api/dates/:id/select|confirm|complete`、`POST|GET /api/feedback`、
`POST /api/reports`、`POST /api/blocks`、`POST /api/safety/checkins`、
`GET /api/admin/reviews`、`POST /api/admin/reviews/:userId`、
`GET /api/admin/reports`、`POST /api/admin/reports/:id/resolve`。

补充接口（契约 §9 未列出）：`GET|PUT /api/safety/emergency-contact`（只存最小信息，电话仅返回掩码）。

## curl 示例

```bash
BASE=http://127.0.0.1:8787
UID=11111111-1111-4111-8111-111111111111

# 健康检查（公开）
curl -s $BASE/healthz

# 本人信息 / 资料
curl -s $BASE/api/me -H "x-dev-user-id: $UID"
curl -s $BASE/api/profile -H "x-dev-user-id: $UID"

# 更新资料（12 字段中任意子集；version 冲突返回 409）
curl -s -X PUT $BASE/api/profile \
  -H "x-dev-user-id: $UID" -H 'content-type: application/json' \
  -d '{"fields":{"city":"上海","occupation":"产品经理"},"expectedVersion":1}'

# 同意（ai_agent/sensitive_profile 会映射为 ai_dialogue/privacy，并在响应里带 requestedType）
curl -s -X POST $BASE/api/consents \
  -H "x-dev-user-id: $UID" -H 'content-type: application/json' \
  -d '{"type":"ai_agent","version":"2026-12-01","granted":true}'

# 首页 / 通知
curl -s $BASE/api/home -H "x-dev-user-id: $UID"
curl -s -X POST $BASE/api/notifications \
  -H "x-dev-user-id: $UID" -H 'content-type: application/json' -d '{"markAll":true}'

# 举报（幂等）
curl -s -X POST $BASE/api/reports \
  -H "x-dev-user-id: $UID" -H 'content-type: application/json' \
  -H 'Idempotency-Key: demo-report-1' \
  -d '{"targetUserId":"22222222-2222-4222-8222-222222222222","reason":"harassment","detail":"示例"}'

# 拉黑
curl -s -X POST $BASE/api/blocks \
  -H "x-dev-user-id: $UID" -H 'content-type: application/json' \
  -d '{"targetUserId":"22222222-2222-4222-8222-222222222222"}'

# 约会签到（safe / need_help）
curl -s -X POST $BASE/api/safety/checkins \
  -H "x-dev-user-id: $UID" -H 'content-type: application/json' \
  -d '{"dateId":"<dateId>","status":"safe"}'

# 紧急联系人（电话只回掩码）
curl -s -X PUT $BASE/api/safety/emergency-contact \
  -H "x-dev-user-id: $UID" -H 'content-type: application/json' \
  -d '{"name":"家人","phone":"13800138000","relation":"parent"}'

# 触发匹配（admin/ops；回环调试身份可覆盖角色）
curl -s -X POST $BASE/api/matching/run \
  -H "x-dev-user-id: $UID" -H 'x-dev-role: admin' -H 'content-type: application/json' \
  -d '{"scope":"all","limit":50,"dryRun":false}'
```

## 测试

```bash
# 产品 API（56 个用例，真实 HTTP + fetch，无外网/云依赖）
node --test backend/api

# 安全合规引擎（14 个用例）
node --test "backend/engines/safety/**/*.test.cjs"
```

`backend/api/index.js` 是测试入口垫片：Node 24 的 `node --test <目录>` 不会递归收集
`*.test.cjs`，垫片让契约要求的 `node --test backend/api` 原样可用；生产请勿用它启动。

## 安全能力实现状态

| 能力 | 状态 |
| --- | --- |
| 18+ 年龄门槛、入池硬门槛 | **已实现**（基于 `birth_date` 派生，不下发原值） |
| 同意记录（terms / privacy / ai_dialogue，含撤回与版本） | **已实现**（本地仓储；`ai_agent`→`ai_dialogue`、`sensitive_profile`→`privacy` 兼容映射） |
| 内容审核适配层 | **接口 + mock 已实现**；腾讯云、阿里云实现为**未验证占位**，未联调、无密钥、无网络调用 |
| 举报去重 / 优先级 / 审计 | **已实现**（同人同因 24h 去重合并） |
| 封禁 / 拉黑 | **已实现**（拉黑即解除在途 match 与 date） |
| 约会签到（safe / need_help） | **已实现**（need_help 生成引导与通知，不自动报警） |
| 紧急联系人 | **已实现**（本地存最小信息 + 电话掩码；无短信通道） |
| 账号删除（30 天宽限 + 撤销） | **已实现**（本地仓储） |
| 审计日志 | **已实现**（内存/仓储；不含正文与密钥） |
| 短信通知 / 实名认证 | **未实现、未验证**（无供应商接入） |
| Supabase 真实 token 校验 | **代码已接，但本环境无云凭证，未对外部真实项目验证** |
| 内容审核真实厂商判定 | **未验证**（mock 规则判定，误判需人工复核） |

## 已知差异与待决（需集成线/负责人确认）

1. **clock 形态**：Lane A 仓储与 Lane B/C 引擎用 `{ now() }`，API 内部用 `clock()`；已在 `server.cjs` 边界转换。
2. **资料形态**：Lane A `profiles.getOwn/saveProfile` 为扁平字段 + 原始值输入；API 在 `services.cjs` 做双向归一化。
3. **日期列表 scope**：Lane A 只接受 `all|upcoming|past`；契约的 `completed/cancelled` 在 `listDatesCompat` 中映射为 `past` 并按状态过滤。
4. **同意枚举**：Lane A 枚举只有 `terms/privacy/ai_dialogue/photo_processing/marketing`；`ai_agent`、`sensitive_profile` 走兼容映射，建议后续统一到契约命名。
5. **匹配 run scope**：契约/引擎用 `all|user`，Lane A `matching.createRun` 只接受 `weekly|manual|backfill`；API 边界统一记 `manual`。
6. **入池状态**：Lane A 内存仓储的 onboarding 会话无法进入 `S4_CONFIRM`（无状态推进接口），因此内存模式演示用户 `onboardingCompleted=false`，`/api/matching/run` 返回 0 候选；需 Lane A 补齐或集成线用种子数据绕过。
7. **CORS 端口**：除契约默认端口外补充了 8000/8787，便于本地静态页调试。
8. **紧急联系人**：`/api/safety/emergency-contact` 为补充接口，契约 §9 未列出。
9. **LLM**：未配置模型时对话引擎不启用（双分身对话相关能力 501），匹配引擎仍可用。
