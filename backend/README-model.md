# backend 模型服务配置层

> 单文件事实来源 + 注入式客户端 + 只计量不拦截的用量统计 + 自检 CLI。
> **零第三方依赖**：只用 Node 内置模块（`node:fs` / `node:crypto` / `globalThis.fetch` / `process.loadEnvFile`），
> 不需要 `npm install` / `pnpm install`，`node` 直接跑。

规格依据（已核实，未编造）：

| 项 | 值 |
|---|---|
| 兼容协议 | OpenAI 兼容，`base_url = https://open.bigmodel.cn/api/paas/v4` |
| 鉴权 | 请求头 `Authorization: Bearer <API_KEY>` |
| 对话 | `POST /chat/completions` |
| 向量 | `POST /embeddings` |
| 对话旗舰模型 | `glm-5.4` |
| 普惠快模型（无审） | `glm-5.3-flash` |
| 向量模型 | `embedding-3`，维度 **256–2048 可自定义**，输入上限 8K tokens，**0.5 元/百万 tokens** |

---

## 目录结构

```
backend/
├── config/
│   └── models.config.mjs     ← 唯一模型配置（含环境变量映射注释表）
├── lib/
│   ├── env.mjs               ← .env 加载 / 校验 / 脱敏 / 占位识别
│   ├── zhipu.mjs             ← 智谱客户端（超时 / 重试 / 退避 / 错误脱敏）
│   └── cost.mjs              ← 价格表 / usage 计量 / 汇总
├── scripts/
│   ├── doctor.mjs            ← 健康检查 CLI
│   └── selftest.mjs          ← 离线自测（假 fetch，不发真实请求）
├── .env.example              ← 模板（可提交）
├── .env                      ← 真实密钥（已被 .gitignore 忽略，禁止提交）
├── .usage/                   ← 计量 JSONL（已被 .gitignore 忽略）
└── package.json              ← name=backend, type=module, dependencies 为空
```

---

## 快速开始

```bash
cd backend

# 1. 建 .env（Windows PowerShell 注意：用 .NET 写 UTF-8 无 BOM，或直接用编辑器保存为「UTF-8 无 BOM」）
cp .env.example .env
#   然后编辑 .env，把 ZHIPU_API_KEY=CHANGE_ME 换成真实 key

# 2. 离线自检（不发网络请求）
node scripts/doctor.mjs

# 3. 真实连通性检查（会消耗极少量 token）
node scripts/doctor.mjs --live

# 4. 配置层自身单测（假 fetch，全离线）
node scripts/selftest.mjs
```

`package.json` 里也挂了同名脚本，若环境有 npm 可写 `npm run doctor`，但**不需要安装任何依赖**。

---

## 环境变量清单

**“谁能看到”列的含义**：`服务端进程` = 只有后端 Node 进程内存可见，任何前端 bundle / 日志 / JSON 都不应出现；`本地开发者` = 写了 `.env` 的开发者本人可见；`所有人` = 可公开。

### 必填

| 变量名 | 必填 | 默认值 | 说明 | 谁能看到 |
|---|---|---|---|---|
| `ZHIPU_API_KEY` | **是** | 无 | 智谱 API Key；`sk-xxxx` / `CHANGE_ME` 等占位值会被识别为无效 | 仅服务端进程 + 本地开发者；日志里只能出现 `abcd***wxyz` 形式 |

### 可选：供应商与地址

| 变量名 | 必填 | 默认值 | 说明 | 谁能看到 |
|---|---|---|---|---|
| `MODEL_PROVIDER` | 否 | `zhipu` | `zhipu` / `local` / `mock`（配置层声明） | 所有人 |
| `ZHIPU_BASE_URL` | 否 | `https://open.bigmodel.cn/api/paas/v4` | OpenAI 兼容网关地址 | 所有人 |

### 可选：对话模型

| 变量名 | 必填 | 默认值 | 说明 | 谁能看到 |
|---|---|---|---|---|
| `ZHIPU_CHAT_MODEL_FAST` | 否 | `glm-5.3-flash` | fast 档模型 | 所有人 |
| `ZHIPU_CHAT_MODEL_BALANCED` | 否 | `glm-5.4` | balanced 档模型 | 所有人 |
| `ZHIPU_CHAT_MODEL_STRONG` | 否 | `glm-5.4` | strong 档模型 | 所有人 |
| `ZHIPU_CHAT_MODEL` | 否 | 空 | 设了则三档统一指向它 | 所有人 |
| `ZHIPU_CHAT_SNAPSHOT` | 否 | `glm-5.4,glm-5.3-flash` | 模型快照/兜底候选（仅声明） | 所有人 |

### 可选：按用途覆盖

purpose 名转大写、`-`/空格换 `_`。四个字段：`_TIER` / `_TEMPERATURE` / `_MAX_TOKENS` / `_TIMEOUT_MS`，外加 `_MODEL` 可钉死单个模型。

| 变量名示例 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `ZHIPU_PURPOSE_ONBOARDING_EXTRACT_TEMPERATURE` | 否 | `0.2` | 资料抽取温度 |
| `ZHIPU_PURPOSE_ONBOARDING_EXTRACT_TIMEOUT_MS` | 否 | `30000` | 抽取超时（放宽） |
| `ZHIPU_PURPOSE_DIALOGUE_AGENT_TIER` | 否 | `fast` | 双分身对话档位 |
| `ZHIPU_PURPOSE_DIALOGUE_AGENT_TIMEOUT_MS` | 否 | `8000` | **对话编排单轮超时 8000ms**（后端设计约束） |
| `ZHIPU_PURPOSE_MODERATION_TEXT_TEMPERATURE` | 否 | `0` | 审核辅助温度 |
| `ZHIPU_PURPOSE_RED_LETTER_SUMMARY_MAX_TOKENS` | 否 | `900` | 红娘信长度 |

各用途默认值（`node scripts/doctor.mjs` 会原样打印这份表）：

| purpose | tier | 默认模型 | temperature | max_tokens | timeout_ms | 说明 |
|---|---|---|---|---|---|---|
| `onboarding_extract` | balanced | `glm-5.4` | 0.2 | 2500 | 30000 | 对话式资料抽取：自然语言 → 画像 JSON（L1） |
| `dialogue_agent` | fast | `glm-5.3-flash` | 0.8 | 400 | **8000** | 双分身对话：A↔B 各 3~5 轮（L3） |
| `moderation_text` | balanced | `glm-5.4` | 0.0 | 600 | 20000 | 文本审核辅助，只出风险标签 |
| `red_letter_summary` | balanced | `glm-5.4` | 0.7 | 900 | 20000 | 红娘信：每周匹配结果摘要 |
| `profile_chat` | balanced | `glm-5.4` | 0.5 | 600 | 8000 | 资料页引导式追问（非结构化） |
| `profile_embedding` | - | `embedding-3` | - | - | 15000 | 画像向量，走 `/embeddings` |

### 可选：embedding

| 变量名 | 必填 | 默认值 | 说明 | 谁能看到 |
|---|---|---|---|---|
| `ZHIPU_EMBEDDING_MODEL` | 否 | `embedding-3` | 向量模型 | 所有人 |
| `ZHIPU_EMBEDDING_DIMENSIONS` | 否 | `1024` | 维度，**仅允许 256–2048 整数**，越界直接报错 | 所有人 |
| `ZHIPU_EMBEDDING_NORMALIZE` | 否 | `true` | 归一化为单位长度，保证余弦/内积可比 | 所有人 |
| `ZHIPU_EMBEDDING_TIMEOUT_MS` | 否 | `15000` | 向量请求超时 | 所有人 |
| `EMBEDDING_TABLE_DIMENSIONS` | 否 | 空 | 人工回填的**库内实际维度**，供 doctor 第 6 项比对 | 所有人 |

### 可选：重试

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `ZHIPU_MAX_ATTEMPTS` | 否 | `3` | 总尝试次数（含首次） |
| `ZHIPU_RETRY_BASE_DELAY_MS` | 否 | `500` | 首次退避基准 |
| `ZHIPU_RETRY_BACKOFF` | 否 | `2` | 每次退避倍数（500 → 1000 → 2000） |

重试条件：**仅** 429 / 500 / 502 / 503 / 504 / 网络错误 / 超时。其余 4xx（含 401/400）**立即失败**，不浪费额度。
429 优先读响应头 `Retry-After`（秒数或 HTTP 日期），无则指数退避；单次等待上限 30s。

### 可选：预算与日志

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `MODEL_BUDGET_ENFORCED` | 否 | **`false`** | 预算是否拦截。**当前策略：不封顶，只计量** |
| `MODEL_BUDGET_PER_PAIR_TOKENS` | 否 | `null` | 每对分身对话 token 上限（当前不启用） |
| `MODEL_BUDGET_PER_USER_DAILY_CNY` | 否 | `null` | 每用户每日金额上限（当前不启用） |
| `MODEL_LOG_RECORD_USAGE` | 否 | `true` | 是否写 `.usage/*.jsonl` |
| `MODEL_LOG_PII_MODE` | 否 | `hash` | `raw` / `hash` / `off`；**默认 hash**，日志里只落 PII 哈希，不落原文 |

### 可选：本地模型预留

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `MODEL_PROVIDER` | 否 | `zhipu` | 切本地时设 `local` |
| `LOCAL_MODEL_ENABLED` | 否 | `false` | 客户端工厂的**执行开关**（见下方说明） |
| `LOCAL_MODEL_BASE_URL` | 否 | `http://127.0.0.1:11434/v1` | 本地 OpenAI 兼容地址（默认 Ollama 端口） |
| `LOCAL_MODEL_NAME` | 否 | 空 | 本地模型名；为空时启用会直接报错，避免落到默认模型 |
| `LOCAL_MODEL_API_KEY` | 否 | 空 | 本地网关鉴权；为空则不发送 `Authorization` 头 |
| `LOCAL_MODEL_TIMEOUT_MS` | 否 | `15000` | 本地推理超时 |

### 可选：doctor 第 6 项连库

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `DATABASE_URL` | 否 | 空 | 设置后 doctor 才认为“有库可比”；doctor 打印时**自动剥掉密码** |
| `SUPABASE_URL` / `SUPABASE_SECRET_KEY` | 否 | 空 | 只读展示“是否已配置”，不打印值 |

---

## 密钥安全：只应存在于服务端

1. **唯一可信位置**：Supabase Edge Function secrets（`supabase secrets set ZHIPU_API_KEY=...`）或服务器 `/etc/.../.env` 之类的进程环境变量。
2. **绝不进前端**：`gitee/app/`（uni-app H5）打包产物是公开静态资源，任何写进去的 key 都等于公开。
   H5 只能调自己的后端（Edge Function / API），由后端代调智谱。
3. **绝不进仓库**：`.gitignore` 已覆盖 `.env`、`*.env`（`.env.example` 除外）、`.usage/`、`*.log`、`*.pem`、`*.key`。
   提交前可自查：`git ls-files | findstr ".env"`，只应看到 `.env.example`。
4. **绝不进日志**：
   - 展示密钥一律用 `lib/env.mjs` 的 `redact()`，只保留前 4 后 4（`abcd***wxyz`），长度 ≤ 8 一律 `***`。
   - 错误对象用 `redactText()` 兜底，`Bearer xxx` 与 `sk-xxx` 形态都会被抹掉；
     `ZhipuError` 不保存原始 `cause` 对象（可能带请求头），只保存一行脱敏摘要。
   - `doctor.mjs` 的任何输出（包括 `--json`）都不含完整 key；`DATABASE_URL` 打印前剥密码。

> 实测踩坑（Windows）：PowerShell `Set-Content -Encoding utf8` 或记事本“UTF-8”会写入 **UTF-8 BOM**，
> `process.loadEnvFile` 不会剥离，第一行变量名会变成 `\uFEFFZHIPU_API_KEY`，key 静默读不到。
> `lib/env.mjs` 已自动检测并剥离 BOM，doctor 会提示“检测到 UTF-8 BOM，已自动剥离”。

---

## 切换本地模型（三步，零改代码）

正式公司会切到本地模型。因为协议保持 **OpenAI 兼容**（同一套 `/chat/completions`、`/embeddings`、
`Authorization: Bearer`），业务代码无需改动，只换三处环境变量：

```bash
# 第 1 步：声明供应商
MODEL_PROVIDER=local

# 第 2 步：本地网关地址（Ollama 默认 http://127.0.0.1:11434/v1；
#         vLLM / LM Studio / llama.cpp server 同理，只要是 OpenAI 兼容端点即可）
LOCAL_MODEL_BASE_URL=http://127.0.0.1:11434/v1

# 第 3 步：本地模型名
LOCAL_MODEL_NAME=qwen3:14b

# 建议同时打开执行开关（见下方「两个消费者」）
LOCAL_MODEL_ENABLED=true
```

切换后验证：

```bash
node scripts/doctor.mjs          # 第 5 项应显示 provider=local 与本地模型
node scripts/doctor.mjs --live   # 真实打本地端点，验证连通与维度
```

**`MODEL_PROVIDER` 有两个消费者（注意）**：

- `config/models.config.mjs` 读它决定 `provider` 字段（“声明”）；
- `createConfiguredClient()` 用 `ENABLE_LOCAL_MODEL` 或 `LOCAL_MODEL_ENABLED=true` 决定**实际请求打向谁**（“执行”）。

所以要真正切过去，`MODEL_PROVIDER=local` 与 `LOCAL_MODEL_ENABLED=true` 一起设；只设前者不会改路由，
这是刻意的：防止只改了一个“声明”变量就误把线上流量打到未验证的本地端点。

本地模型注意点：

- `glm-5.4` / `glm-5.3-flash` 这类模型 ID 在本地不存在，需用 `ZHIPU_PURPOSE_<用途>_MODEL`
  或 `ZHIPU_CHAT_MODEL` 统一指向本地模型名；
- 本地端点若不支持 `response_format: {"type":"json_object"}`，抽取类用途会退化为“提示词要求 JSON + 代码侧兜底解析”；
- 向量维度由本地模型决定，**不再受 1024 约束**，切换后必须重建向量表（见下节）。

---

## embedding 维度变更风险 ⚠️

`embedding-3` 支持 256–2048 自定义，本项目默认 **1024**：它是“检索质量 / 存储与计算成本”的平衡点，
也便于把 pgvector 列直接建成 `vector(1024)`。

**一旦库里有存量向量，改 `ZHIPU_EMBEDDING_DIMENSIONS` 不是改个配置就完了**：

1. 新旧向量维度不同，`<=>` / `<#>` 运算直接报 “different vector dimensions”，相似度召回全部失败；
2. 即使重建列宽，混着旧向量会让同一用户出现两条不同维度的记录，排序结果失真且难排查；
3. 换模型（如 `embedding-3` → 本地模型）等价于换维度，风险同上。

正确顺序：

```sql
-- 1) 停写：暂停 L2 召回与资料入库任务
-- 2) 新建临时列而不是原地改（保留回滚能力）
ALTER TABLE <向量表> ADD COLUMN embedding_v2 vector(<新维度>);
-- 3) 全量重算：遍历所有画像文本调用 /embeddings（新维度）回填 embedding_v2
-- 4) 校验覆盖率 100% 后再切换读取列与索引
-- 5) DROP COLUMN embedding; ALTER TABLE ... RENAME COLUMN embedding_v2 TO embedding;
-- 6) REINDEX / 重建 ivfflat 或 hnsw 索引（索引参数与维度绑定）
```

`doctor` 第 6 项的行为：`DATABASE_URL` 未设 → **SKIP** 并说明；设了但没给 `EMBEDDING_TABLE_DIMENSIONS`
→ 仍 **SKIP**，并打印核对用的 SQL（doctor 零依赖，不连库）；两者都有 → 维度一致 PASS，不一致 **FAIL**。

---

## doctor 用法

```bash
node scripts/doctor.mjs           # 离线自检
node scripts/doctor.mjs --live    # 额外真实调用 health() 与 embed()
node scripts/doctor.mjs --json    # JSON 输出（密钥同样脱敏）
```

逐项含义：

| # | 检查 | PASS | FAIL | SKIP |
|---|---|---|---|---|
| 1 | Node 版本 ≥ 20 | v20+ | 低版本（缺 `loadEnvFile` / `AbortSignal.timeout`） | - |
| 2 | `.env` 是否加载、`ZHIPU_API_KEY` 是否设置 | 已设置 | 未设置 → 打印配置指引 | - |
| 3 | key 是否占位值 | 非占位 | `sk-xxxx` / `your-` / `<...>` / `CHANGE_ME` / `test-placeholder` | key 未设置 |
| 4 | key 脱敏显示 | 显示 `abcd***wxyz` | - | key 未设置 |
| 5 | 模型配置解析（每 purpose → 模型/温度/超时） | 全部可解析 | 缺用途 / 空模型 / 非法超时 | - |
| 6 | embedding 维度 vs 已有向量表 | 维度一致 | 维度不一致 | `DATABASE_URL` 未设 或 未给 `EMBEDDING_TABLE_DIMENSIONS` |
| 7 | 是否启用预算 | `budget_enforced=true` | - | -（`false` → **WARN**「预算不封顶，仅计量」） |
| 8 | `--live` 真实 health() + embed() | 可用且维度一致 | 鉴权失败 / 网络失败 / 维度不一致（错误已脱敏） | 未传 `--live`，或 key 未设置/为占位 |

**退出码**：`0` = 全部 PASS 或有 SKIP（WARN 不影响）；`1` = 存在 FAIL。

> 注意：第 2、3 项本身是 FAIL，因此**没有任何真实 key 时 `doctor` 必然退出 1**。
> 这是刻意的：CI 里用 `node scripts/doctor.mjs` 当门禁时，缺 key 会直接拦下。
> 如果只想检查配置结构而不关心 key，看第 5、6、7 项结果即可（`--json` 里逐项可读）。

---

## 代码用法

```js
import { resolveModel, modelsConfig, createConfiguredClient } from './config/models.config.mjs';
import { chatWithMetering, summarizeUsage } from './lib/cost.mjs';

// 1) 解析某用途的最终参数
const { model, temperature, maxTokens, timeoutMs } = resolveModel('dialogue_agent');

// 2) 构造客户端（key 从 .env / 环境变量读取；测试时可注入 fetchImpl）
const { client } = await createConfiguredClient();

// 3) 调用 + 自动计量（预算不封顶，只记账）
const result = await chatWithMetering(client, {
  purpose: 'dialogue_agent',
  model,
  temperature,
  maxTokens,
  timeoutMs,
  responseFormat: 'json',
  messages: [{ role: 'user', content: '...' }],
  pairId: 'pair-uuid',
});
// result = { ok: true, data, usage: { promptTokens, completionTokens, totalTokens }, latencyMs, attempts }

// 4) 汇总用量
const summary = summarizeUsage({ from: '2026-12-01', to: '2026-12-31' });
```

### 返回结构与错误

- 成功：`{ ok: true, data, usage, latencyMs, attempts }`
- 失败：抛 `ZhipuError`，字段 `status`（HTTP 状态码，网络错误/超时为 `null`）、
  `code`（智谱 `error.code` 原样，如 `1000`/`1302`；网络错误为 `NETWORK_ERROR`，超时为 `TIMEOUT`）、
  `retryable`（是否可重试）、`latencyMs`、`attempt`；`message` 已脱敏。
- `health()` 不抛错，返回 `{ ok, status, code, message, latencyMs, model, items }`，方便 CLI 打印。

### 计量与价格

- 计量文件：`backend/.usage/usage-YYYY-MM-DD.jsonl`，每次调用一行，含 `purpose/model/token 数/耗时/是否成功/金额`，
  PII 只存哈希（`pairIdHash` / `userIdHash`），不存原文。
- 价格表（`lib/cost.mjs` 的 `PRICE_TABLE`）：
  - `embedding-3` = **0.5 元/百万 tokens**（已核实）→ 能算出 `cny`；
  - `glm-5.4` / `glm-5.3-flash` → 单价**未确证**，填 `null`，返回 `cny: null` + `note`「需在智谱定价页核对后填入」。
    **不要凭印象补数字**；核对后改 `PRICE_TABLE` 即可，计量历史不受影响。
- 因为没有单价，`summarizeUsage()` 里这几类模型只统计 token，并在 `unpriced` 数组里标出，
  金额不会被默默当成 0。
- **只计量不拦截**：`budget_enforced=false`，`recordUsage()` 永不拒绝调用。将来要封顶，
  请在编排层读 `modelsConfig.guardrails` 后拦截，别改计量逻辑。

---

## 自测

```bash
node scripts/selftest.mjs
```

全部用注入的假 `fetch`，**不发任何真实网络请求**。覆盖：

- 配置默认值 / `resolveModel` / 维度边界 / 未知用途报错
- 占位值与真实形态 key 的区分、`redact` 前 4 后 4、`redactText`、`DATABASE_URL` 剥密码
- 客户端：正常 chat/embed、请求 URL 与鉴权头、`max_tokens` 映射、`response_format`
- 429 + `Retry-After` 重试、429/5xx 指数退避 500→1000、5xx 重试耗尽、401 不重试
- 超时（真实 `AbortSignal.timeout`，`code=TIMEOUT`）、网络错误重试
- 错误脱敏：智谱错误体回显 key、网关返回 HTML 错误页，均不泄露
- 价格表未知单价 → `cny: null`、embedding 计费、JSONL 写入与聚合
- doctor：有 key / 无 key / 占位 key 三种结构

注意：selftest 会通过 `recordUsage()` 往 `backend/.usage/` 写几行测试计量（已被 `.gitignore` 忽略）；
需要清零时删掉该目录即可。
