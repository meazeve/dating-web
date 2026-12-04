# 隐藏运维后台 + 客服后台（`backend/admin/`）

零 npm 依赖，Node 内置 `http`，CommonJS。

## ⚠️ 最重要的一条

**"隐藏 URL" 不等于 "访问控制"。**

隐藏路径只做到「不公开入口」。它**不是**门：路径会出现在浏览器历史、代理日志、Referer、截图、口头传播里，
任何拿到路径的人都能请求到这台服务器。真正的门是**服务端 + 数据库**的校验：

1. **登录**：Supabase Auth 邮箱密码，服务端换到 `access_token`（只留在服务端内存，不下发浏览器）
2. **角色**：用 `service_role` 查 `admin_roles`（`revoked_at is null`）；没有角色 = 403
3. **逐接口权限**：每个路由声明所需权限（`rbac.cjs`），角色不含该权限 = 403
4. **数据库 RPC 内的 `private.p3_require_role()`**：即使前三层被绕过，数据库自己还会再拒一次

猜到路径但没角色 → 403；有角色但越权 → 403；会话过期 → 401。
前台文件（`app/index.html`、`app.js`、`cloud.js`、`config.js`、`layout.css` 等）**一个字节都没改**，前台保持零入口。

## 与数据层的接口（已按实际 SQL 对齐）

`supabase/p3_admin/001_admin.sql`（db-auth）的实际设计与最初口头契约不同，本目录已按**实际 SQL** 适配：

| 项 | 最初契约 | 实际 SQL |
| --- | --- | --- |
| 角色值 | `ops / support / superadmin` | `ops / support / super_admin` |
| 访问方式 | 直接读写表 | 后台表对 anon/authenticated **零授权**，全部走 `public.p3_*` RPC |
| 审计 | 服务端写表 | 只有 RPC 内部 `private.p3_audit()` 能 INSERT，**append-only，连 service_role 都写不进去** |
| 工单状态 | `new/in_progress/resolved/closed` | `open/in_progress/waiting_user/resolved/closed` |
| 模型配置 | 环境变量 + 写回 `app_config` | `llm_model_config` 表 + `p3_get/set_model_config`（真实可写） |

因此本目录**不做**任何直接的表 INSERT/UPDATE：

- **service_role 只用于两件事**：登录时 `SELECT admin_roles` 确认角色；`/auth/v1/admin/users`（默认关闭）。
- **所有业务读写**都用管理员本人的 `access_token` + anon `apikey` 调 `p3_*` RPC，
  由数据库在同一事务里完成角色校验与审计写入。
- 业务变更的审计（`role_grant` / `user_ban` / `model_config_change` / `ticket_reply` /
  `ticket_status_change` / `data_export` / `profile_view`）**由数据库写**，本层不重复写、也写不进去。

## 启动

```bash
export ADMIN_OPS_PATH="$(openssl rand -hex 16)"        # 32 位随机串，不要提交进仓库
export ADMIN_SUPPORT_PATH="$(openssl rand -hex 16)"
export SUPABASE_URL="http://127.0.0.1:54321"
export SUPABASE_SECRET_KEY="..."                       # service_role，只留在服务端
export SUPABASE_ANON_KEY="..."                         # 登录换 token + RPC 的 apikey（公开值）
export ADMIN_PORT=8890
node backend/admin/run.cjs
```

`ADMIN_OPS_PATH` / `ADMIN_SUPPORT_PATH` **必填**。缺失、过短（<16）、过于可猜（`admin`/`ops`/`support` 等）
或两者相同时，进程直接拒绝启动——**绝不回退到默认路径**。

| 后台 | 地址 | 允许的角色 |
| --- | --- | --- |
| 运维 | `http://127.0.0.1:8890/$ADMIN_OPS_PATH/` | `ops`、`super_admin` |
| 客服 | `http://127.0.0.1:8890/$ADMIN_SUPPORT_PATH/` | `support`、`super_admin` |

其他任何路径一律 `404 {"error":"not_found"}`，响应里不含任何关于后台存在的线索。

## 权限边界（与数据库 RPC 的角色数组逐条对齐）

| 能力 | 接口 | support | ops | super_admin |
| --- | --- | :---: | :---: | :---: |
| 工单列表 / 详情 | `GET /api/tickets`、`GET /api/tickets/:id` | ✅ | ❌ | ✅ |
| 工单回复 + 状态流转 | `POST /api/tickets/:id/reply` | ✅ | ❌ | ✅ |
| 模型配置查看 | `GET /api/model-config` | ❌ | ✅ | ✅ |
| 模型配置写入（必须填原因） | `POST /api/model-config` | ❌ | ✅ | ✅ |
| 用量与成本 | `GET /api/usage` | ❌ | ✅ | ✅ |
| 用量 CSV 导出 | `GET /api/usage/export.csv` | ❌ | ✅ | ✅ |
| 角色表查看 | `GET /api/roles` | ❌ | ✅ | ✅ |
| 角色授予 / 撤销（必须填原因） | `POST /api/roles/grant`、`/revoke` | ❌ | ❌ | ✅ |
| 封禁查看 | `GET /api/bans` | ❌ | ✅ | ✅ |
| 封禁 / 解封（必须填原因） | `POST /api/bans/ban`、`/unban` | ❌ | ✅ | ✅ |
| 审计：只看自己的操作 | `GET /api/audit/self` | ❌ | ✅ | ✅ |
| 审计：全量 | `GET /api/audit` | ❌ | ❌ | ✅ |
| 用户浏览（默认关闭） | `GET /api/users`、`/api/users/:id` | ❌ | ✅ | ✅ |

### 角色关系：职责分离，不是偏序（team-lead 已裁定）

最初需求里的「客服权限严格小于运维」是派单时的措辞，**不是用户原话**，team-lead 已纠正并裁定
**保持不可比**。这在安全上严格优于偏序：做成偏序必须给 ops 加工单权限，那是**扩大** ops 权限面、
违反最小权限。现在是职责分离 —— 客服管工单、运维管模型/用量/封禁、超管管角色与全量审计。
数据库层（db-auth）同样保持不可比，本目录如实反映，**没有伪造 ops 的工单权限**。

## email 脱敏边界（⚠️ 别叠两层）

数据库的 `private.p3_mask_email()` 已经脱敏，格式是 **`ab***@outlook.com`**（保留 local part 前 2 字符
+ **完整域名**）；`super_admin` 拿到明文（数据库按 `v_role` 决定）。所以：

| 数据来源 | 是否已脱敏 | 应用层怎么做 |
| --- | --- | --- |
| `p3_ops_user_snapshot`、`p3_support_ticket_detail` 等 **RPC** | ✅ 数据库已脱敏 | **直接透传，禁止再调 `maskEmail()`** |
| Supabase **Auth Admin API**（`/api/users` 列表） | ❌ 原始数据 | 用 `maskAuthUser()` / `maskEmail()` 自己脱敏（`r***@e***.com`） |

叠两层会产出 `r***@o***.com` —— 域名也被掩掉，客服/运维无法辨认，而且**不会抛错、不会让测试失败**，
只在真打开页面时才暴露。所以有防回归单测：断言 RPC 路径输出的 email 匹配
`^[^@\s]{0,2}\*\*\*@[^@\s]+\.[^@\s]+$`（域名完整）且**不等于** `r***@e***.com`。
已实测：把 `maskEmail()` 加回去，该断言立刻失败。

完整 email **不经任何 RPC 返回**（team-lead 决策：客服在系统内回复就能处理工单）。
需要完整 email 时走超管 + psql。

`intro` / `expect` 对 support 与 ops 都**不脱敏**（用户工单常是"我这段资料写错了"，看不到内容没法判断），
只在应用层做长度截断。

## 与 llm 层的对接（`llm-bridge.cjs`）

已按 `backend/llm/` 的**实际导出**适配：

- `config.cjs` → `loadConfig(env, overrides)` + `toPublicView(config)`
- `usage.cjs` → `createUsageTracker` / `toLedgerFields`（**没有**进程内快照接口，用量一律读数据库）
- `client.cjs` → 统一调用入口

### 模型配置切换是真功能（已接线）

```
llm_model_config 里 is_active 的行
  → deriveOverrides()  → { routes: { <用途>: { provider, model } } }
  → loadConfig(env, overrides) → toPublicView() → process_snapshot
```

- `GET /api/model-config` 同时返回 `configs`（数据库）、`process_snapshot`（本进程**实际生效**配置）、
  `overrides.{applied,value,reason}`。
- `POST /api/model-config` **先在内存里把变更套到现有配置上，用 llm 层的同一套校验试跑**
  （`llm.validate()`），不通过就返回 400 `invalid_model_config`，**不落库、不写审计**。
  校验信息对操作者有价值（该改哪个环境变量、填了哪个模型 id），但原始错误会带内部路径。
  发到浏览器前**唯一脱敏层是 llm 层自己的 `backend/llm/public-error.cjs#toPublicError()`**，
  响应同时透出 `kind` / `retryable`（不自己猜）。
  ⚠️ `toPublicError` 自 2026-12-04 起是**白名单式**：`message` 由 llm 层按 `kind` 生成固定模板 +
  白名单 token（环境变量名 / model id / provider / 用途 / endpoint / 纯整数），
  绝对路径、文件名、URL、主机名、栈、cause 一律不出现。
  因此 **server 不再对它的输出跑任何正则**（二次处理只会误伤）；
  `legacySanitize()` 只在 llm 层没提供 `toPublicError`（模块缺失或被替换成替身）时兜底，
  那时输入是原始 `error.message`，抹除式正则才有意义。单测两条路径都覆盖。
  **前端以 `kind` 为主文案来源**（`admin.js` 里有 `LLM_KIND_TEXT` 映射），`message` 只作补充细节，
  不假设 `message` 里会出现某段特定英文原文。
- `deriveOverrides()` 宁可不用 override 也不猜：没有启用行、同一用途多个不同 `(provider, model)`、
  用途不在已知档位 → 都不 override，并在 `overrides.reason` 里如实说明。
- 写回默认关闭（`ADMIN_MODEL_CONFIG_WRITABLE=1` 开启）。

### llm 层的硬约束（照做）

- override 顶层只允许 `provider` 与 `routes`；`routes[purpose]` 只允许 `provider` 与 `model`。
  传 `apiKey` / `baseUrl` / `budgetCny` / `timeoutMs` / `allowUnregisteredModels` 会被 llm 层直接抛错。
  密钥、预算、安全开关只能来自部署环境。
- **每个用途可以有自己的 provider**（llm 层已支持），所以 `deriveOverrides()` 不设置顶层 `provider`：
  没被 override 的用途继续走环境变量的默认 provider。
- `allowUnregisteredModels` 是 **env-only**：切到未登记价格的模型必须改环境变量 + 重启，后台做不到。
  这是 llm-layer 的取舍（让账单不可归因的开关不该由数据库控制）。
- 切 provider 到 deepseek/local 时 **4 个用途都必须有路由**，否则 llm 层报 `No model configured for purpose`。

`process_snapshot` 只透出白名单字段（`defaultProvider` /
`providers[name].{hasApiKey, baseUrlConfigured, apiKeyEnv, baseUrlEnv}` /
`purposes[].{provider,model,source,priced}` / 超时与重试 / `budgetCny` / `budgetCapped` /
`budgetMaxUnpricedCalls` / `budgetMaxUnpricedCallsCapped` / `allowUnregisteredModels`）。
`toPublicView` 由 llm 层保证不含 `apiKey` 与 `baseUrl` 的**值**，本模块再加一层白名单过滤；
单测断言响应里既没有 `apiKey` / `baseUrl` 字段，也没有密钥与 baseUrl 的值。

`apiKeyEnv` / `baseUrlEnv`（llm 层 2026-12-04 追加）是**环境变量名**（如 `DEEPSEEK_API_KEY`），
不是值 —— 后台要提示"缺哪个 key"必须有它。`pickPublic()` 对这两个字段额外做形状校验
（`/^[A-Z][A-Z0-9_]{0,63}$/`），形状不符就丢掉：宁可页面少显示一个变量名，也不透出疑似凭据的东西。
⚠️ 这四个字段**不能统一 `Boolean()`** —— 那会把 `'ZHIPU_API_KEY'` 变成 `true`，页面就拿不到变量名了。

`budgetMaxUnpricedCalls` / `budgetMaxUnpricedCallsCapped` 是 llm 层的**第二道预算熔断**
（未计价调用数上限，`null` = 不限制；与成本熔断是"或"关系）。页面在"本进程实际生效配置"里显示。

**形状漂移检测**：`pickPublic()` 会把 `toPublicView` **没返回**的白名单字段列进 `missing_fields`，
页面据此提示"llm 层形状已变"。不猜默认值、不补字段 —— 宁可显示为空并报警，也不伪造一个看起来正常的值。
单测里另有一条形状断言：只允许白名单键、`defaultProvider` 与每个 `purposes[].provider` 必须能在
`providers` 里找到、旧顶层 `provider` 键不得复活。

**混合 provider 的凭据可见性**：页面按 `snapshot.providers` 列出每个 provider 的
`API key / baseUrl / 状态（可用 / 不可用）`，**缺的时候直接点名要配哪个环境变量**
（`缺失 → 需配 DEEPSEEK_API_KEY`），并逐用途标出"该用途实际用的 provider 是否已配凭据"。
缺凭据时页面顶部出红色提示（点名"用途 → provider" + 需补齐的环境变量名），
因为**切了模型但没配 key 的话调用会直接失败**，不能让操作者以为"切了就行"。

### 用量字段对齐

- 汇总（`p3_llm_usage_summary`）除 `calls/succeeded/failed/*_tokens/cost_cny` 外，还有
  **`unpriced_calls`**：`cost_cny is null` 的条数。**不把 null 当 0 冒充免费**，页面单独展示。
- 导出（`p3_export_llm_usage`）表头：`created_at, request_id, user_id, purpose, provider, model,
  endpoint, prompt_tokens, completion_tokens, total_tokens, cost_cny, priced, status,
  error_kind, latency_ms, attempts`（`error_code` 已改名 `error_kind`）。
- `status` 取值是 `'ok'` / `'error'`（小写）。

#### 成本口径的两个坑（响应与页面都写明了）

1. **`cost_cny` 列宽**：`llm_usage.cost_cny` 现在是 `numeric(18,10)`（llm 层按 8 位小数计价）。
   早期是 `numeric(12,6)`，会把 1 token 的便宜调用四舍五入成 `0.000000` —— 它**仍不是 null**，
   所以 `unpriced_calls`（`cost_cny is null`）**抓不到**，账面会"静默变免费"。
   列宽已修，但汇总 RPC 不返回"priced 且 cost_cny=0"的行数，
   所以响应里的 `cost_precision_note` 如实说明：`cost_cny = 0` 可能是真免费模型，
   也可能是旧列宽时期被抹过的历史行，**不要把 0 直接当成免费调用**。
   页面 `fmtMoney()` 对 `< 0.0001` 的金额改用 8 位小数，避免显示成 `¥0.0000`。
2. **`error_kind` 只有 6 种会落库**：`ERROR_KINDS` 有 9 个值，但
   `config` / `unknown_model` / `budget_exceeded` 在**写 `llm_usage` 行之前**就被 llm 层拦下，
   数据库里不会有对应行。响应里的 `error_kinds_note.{recorded,never_recorded}` 明确列出，
   **看板不要为这三种建指标** —— 它们恒为 0，会给人"没有配置错误"的错觉。
   失败原因分布目前只能从 CSV 导出的 `error_kind` 列看（`p3_llm_usage_summary` 不按 error_kind 分组）。

## 运维用户浏览为什么默认关闭

数据库层提供 `p3_ops_user_snapshot(p_user_id)`（ops / super_admin，**每次调用写 `profile_view` 审计**），
所以留痕问题已经解决。默认关闭的理由是**产品决策，不是技术缺口**：

开启后 ops 会看到 email（数据库已脱敏成 `ab***@outlook.com`）+ `intro` / `expect`（**未脱敏**）。
这属于"ops 该不该看到用户资料内容"的产品决策，默认关闭更保守。

- 默认 `503 not_connected`，页面明确显示"默认关闭"和原因，**不用假数据顶替**。
- `ADMIN_OPS_USER_BROWSING=1` 开启后：
  - **详情**走 `p3_ops_user_snapshot` → 数据库写 `profile_view` 审计（响应里如实标注）；
  - **列表**没有对应 RPC，只能走 Supabase Auth Admin API，邮箱/手机号掩码、
    `user_metadata` / `app_metadata` 不返回，**只有服务端事件审计**（响应里如实标注）。

## 安全实现要点

- **session**：HttpOnly + `SameSite=Strict` + `Path=<该后台的隐藏路径>` 的 cookie。
  不用 localStorage 存 token；`access_token` 只存在服务端内存。
  会话寿命默认 55 分钟（短于 access_token 的 1 小时），避免"会话还在但 JWT 已过期"，
  也避免对写操作做危险的自动重试。
- **CSRF**：所有非 GET 请求必须带 `X-CSRF-Token`（登录时下发），且 `Origin` 必须与 `Host` 一致。
- **角色新鲜度**：会话里的角色每 30 秒重查一次库，撤销角色很快生效；查不到角色 = 拒绝（fail closed）。
- **工单状态机**：`tickets.cjs` 是第一道，`private.p3_ticket_guard()` 是第二道。
  非法转换返回 400 `illegal_transition`，且**不会**写入任何回复；已关闭工单任何回复都被数据库拒（22023 → 400）。
- **脱敏**：邮箱 `r***@e***.com`、手机 `861****8000`；metadata 整包不返回；自由文本截断。
- **响应头**：`X-Robots-Tag: noindex, nofollow, noarchive`、`Cache-Control: no-store`、
  `X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、严格 CSP（`default-src 'none'`，
  脚本样式只允许 `'self'`，因此页面不引入任何 CDN）。页面带 `<meta name="robots" content="noindex">`。
  因为 `style-src 'self'` 会让浏览器**丢弃内联 `style="..."` 属性**，页面里的间距一律走
  `admin.css` 的工具类（`.mt-12` / `.mt-14` / `.mt-16` / `.hint`），`admin.js` 与两个 HTML 里
  没有任何内联 style（`grep -c 'style="'` 为 0）。
- **service_role 泄漏熔断**：所有响应体和响应头发出前都会检查是否包含 `SUPABASE_SECRET_KEY`，
  命中就抛错、返回 500 通用错误。
- **错误不泄露内部结构**：数据库的 `message` / `hint` / `details`、堆栈、内部路径只进服务端 stderr；
  浏览器只拿到按错误码归类的粗粒度响应（42501→403、22023→400、P0002→404、PGRST301→401）。
- **登录限流**：同一 IP+邮箱 10 分钟内失败 8 次后返回 429。
- **防自锁 / 防自我提权**：不能改自己的角色；数据库 `p3_grant_role` / `p3_revoke_role` 也会再拒一次。
- **CSV 注入防护**：导出时对 `= + - @` 开头的单元格加前缀 `'`。

## 「未接入」处理

`contract.cjs` 把 RPC 名与角色表名集中成环境变量可覆盖的适配层：

| 项 | 默认 | 覆盖环境变量 |
| --- | --- | --- |
| RPC 前缀 | `p3_` | `ADMIN_RPC_PREFIX` |
| 角色表 | `admin_roles` | `ADMIN_ROLE_TABLE` |
| 事件审计 RPC | `p3_audit_event` | `ADMIN_AUDIT_EVENT_RPC`（设为空字符串则关闭） |
| 运维用户浏览 | 关闭 | `ADMIN_OPS_USER_BROWSING=1` |
| 模型配置写回 | 关闭 | `ADMIN_MODEL_CONFIG_WRITABLE=1` |

表 / 列 / 函数不存在（PostgREST 404、`42P01`、`42703`、`PGRST202`、`PGRST204`、`PGRST205`）时抛
`NotAvailableError`，接口返回 `503 {"error":"not_connected", ...}`，页面显示"未接入"。
**没有任何假数据路径。**

### 服务端事件留痕（已接上 `p3_audit_event`）

「拒绝 / 登录失败 / 登录成功 / 退出」这类**没走到业务 RPC** 的事件，走 db-auth 提供的
`p3_audit_event`（**仅 service_role 可调**，且只能写服务端事件动作，不能写 `role_grant` 之类，
不能改删任何审计行）。参数：`p_actor_id / p_actor_role / p_action / p_target_type / p_target_id /
p_detail / p_phase`。

- 默认启用（`ADMIN_AUDIT_EVENT_RPC` 不设即用 `p3_audit_event`）；设为空字符串则关闭。
- RPC 不存在或调用失败时退回服务端 stderr：`[admin-event] {...}`。
- **无论哪种都不会让请求失败**——留痕失败不能变成放行，也不能变成 500 掩盖真实的 403。
- `p_actor_role` 传 null 时数据库落成 `'anonymous'`，登录失败这类无会话事件不需要造角色。

## 测试

```bash
cd backend/admin && node --test
```

82 个用例全部通过，覆盖：隐藏路径校验与拒绝启动、未登录被拒、登录但无角色被拒、
角色表未接入时登录被拒、认证服务不可达时 503 fail closed、客服访问运维接口被拒、
客服拿自己会话打运维后台被拒、运维打客服后台被拒、ops 不能改角色/读全量审计但能读自己的审计、
非法工单状态转换被拒且不写回复、合法流转写审计、CSRF / Origin 校验、
service_role 与 access_token 不出现在任何响应、错误不泄露内部结构、数据库错误码映射、
access_token 过期销毁会话、角色撤销后立即失效、llm 快照脱敏、override 校验与 deriveOverrides 歧义处理、
llm 校验信息里的内部路径被抹掉（`toPublicError` 优先 + 模块缺失时本地正则兜底两条路径都测）、
**白名单 message 原样透传不被二次处理**、`toPublicView` 形状断言与 `missing_fields` 漂移检测、
provider 环境变量名（`apiKeyEnv` / `baseUrlEnv`）与第二道预算熔断字段透出、
usage 响应的成本口径与 error_kind 说明字段、
**防双重脱敏（RPC 路径 email 域名必须完整）**、
Auth Admin API 路径仍自行脱敏、未计价调用单独计数、事件审计走 p3_audit_event 且失败不影响拒绝结果、
store 层用对 apikey/JWT 并能识别"表/函数不存在"。
