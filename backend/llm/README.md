# backend/llm —— 模型接入层

统一入口，OpenAI 兼容格式，provider 可切换。零 npm 依赖，只用 Node 内置模块与全局 `fetch`。

- **模型暂时全部用智谱**，但业务代码只认「用途（purpose）」，不认 provider —— 智谱没有被写死在调用方。
- **预算暂时不封顶，但不封顶 ≠ 不记账**：每次调用都记录 token 与估算成本。
- **不依赖数据库**：用量通过注入的 sink 落库，单测不需要 DB。

## 文件

| 文件 | 作用 |
|---|---|
| `config.cjs` | 纯环境变量读取 + 校验。不发网络请求、不读文件 |
| `models.cjs` | 模型注册表（id / 单价 / 上下文 / 最大输出 / 用途）+ 成本估算函数 |
| `client.cjs` | 统一调用入口：超时、错误分类、克制重试、provider 切换 |
| `usage.cjs` | 用量与成本计量 + 可选预算熔断（sink 依赖注入） |
| `.env.example` | 全部环境变量名与说明（**不含任何真实密钥**） |
| `*.test.cjs` | `node --test` 单测，全部用注入的 fake fetch / fake env |

## 快速开始

```bash
# 1. 配环境变量（复制到仓库根的 .env，填真实值；.env 已在 .gitignore 中）
cp backend/llm/.env.example .env

# 2. 跑单测（不需要任何密钥、不联网）
node --test backend/llm/*.test.cjs
```

最小可用配置（智谱）：

```bash
ZHIPU_API_KEY=<你的 key>   # 唯一必填项
```

## 用法

```js
const { loadConfig } = require('./backend/llm/config.cjs');
const { createClient } = require('./backend/llm/client.cjs');
const { createUsageTracker } = require('./backend/llm/usage.cjs');

const config = loadConfig();                       // 读 process.env 并校验
const usage = createUsageTracker({
  budgetCny: config.budgetCny,                     // null = 不封顶
  sink: async entry => { /* 落库：写 llm_usage 表 */ },
});
const client = createClient(config, { usage });

// 对话（最贵、最频繁）
const reply = await client.chat({
  purpose: 'dialogue',
  messages: [{ role: 'user', content: '你好' }],
});

// 结构化抽取（JSON 模式）
const extracted = await client.chat({
  purpose: 'extract',
  messages: [{ role: 'user', content: profileText }],
  responseFormat: 'json',
});

// 向量化
const { vectors } = await client.embed({ input: ['文本A', '文本B'], dimensions: 1024 });
```

`chat()` 返回 `{ content, model, provider, finishReason, usage, attempts, latencyMs, raw }`；
`embed()` 返回 `{ vectors, model, provider, usage, attempts, latencyMs, raw }`。
`usage` 是归一化后的 `{ promptTokens, completionTokens, totalTokens }`。

## 路由是 per-purpose 的 `{ provider, model }`

**每个用途可以走不同 provider。** 这是必须的，不是可选优化：DeepSeek 和本地模型都可能只有
chat 没有 embedding，而 L2 语义粗筛依赖 embedding —— 只有一个全局 provider 的话，
切到 DeepSeek 会直接切断向量化链路。

典型混合配置（**chat 走 DeepSeek，embedding 走智谱**）：

```bash
LLM_PROVIDER=deepseek            # 默认 provider
DEEPSEEK_API_KEY=<key>
ZHIPU_API_KEY=<key>              # embedding 用途要用，所以两个 key 都要配
LLM_MODEL_DEFAULT=deepseek-flash # 覆盖默认 provider 的三个 chat 用途
LLM_PROVIDER_EMBEDDING=zhipu     # embedding 单独指回智谱，用它的内置 embedding-3
```

`loadConfig()` 返回：

```js
{
  provider: 'deepseek',                     // 默认 provider（LLM_PROVIDER）
  providers: {                              // 只含实际被引用的 provider
    deepseek: { name, baseUrl, apiKey },
    zhipu:    { name, baseUrl, apiKey },
  },
  routes: {
    extract:     { provider: 'deepseek', model: 'deepseek-flash' },
    dialogue:    { provider: 'deepseek', model: 'deepseek-flash' },
    reason_card: { provider: 'deepseek', model: 'deepseek-flash' },
    embedding:   { provider: 'zhipu',    model: 'embedding-3' },
  },
  routeSources: { extract: 'LLM_MODEL_DEFAULT', embedding: 'builtin', ... },
  timeoutMs, totalTimeoutMs, maxRetries, budgetCny, allowUnregisteredModels,
  endpoints: { chat: 'chat/completions', embedding: 'embeddings' },
}
```

### 优先级

| | provider | model |
|---|---|---|
| 1 | `overrides.routes.<用途>.provider` | `overrides.routes.<用途>.model` |
| 2 | `LLM_PROVIDER_<用途大写>` | `LLM_MODEL_<用途大写>` |
| 3 | `LLM_PROVIDER`（默认） | `LLM_MODEL_DEFAULT`（**仅 chat 用途，且仅当本用途 provider === 默认 provider**） |
| 4 | `'zhipu'` | provider 内置默认 |

`LLM_MODEL_DEFAULT` 故意只作用于默认 provider 的 chat 用途 —— 否则会把一个 provider 的模型名
悄悄安到另一个 provider 上。跨 provider 必须用 `LLM_MODEL_<用途>` 或 `LLM_PROVIDER_<用途>`。

**凭据只对实际被引用的 provider 校验**（默认 provider 总是先校验，避免缺 key 被路由错误掩盖）。

### 向后兼容

`LLM_PROVIDER` + `LLM_MODEL_<用途>` 的旧用法**完全继续有效** —— 它们就是 per-purpose 的默认值来源。
override 的 `routes[用途]` 同时接受两种形状：

```js
{ routes: { dialogue: 'glm-4-plus' } }                        // 旧：只覆盖 model
{ routes: { dialogue: { provider: 'deepseek', model: 'deepseek-flash' } } }  // 新
```

## 各用途用哪个档位

内置默认（zhipu），全部可用 `LLM_MODEL_<用途大写>` 覆盖：

| 用途 | 默认模型 | 单价 | 为什么 |
|---|---|---|---|
| `extract` | `glm-4-flash-250414` | 免费 | 结构化抽取，容错高，量大 |
| `dialogue` | `glm-4-air-250414` | ¥0.5 / 百万 token | **核心体验 + 演示重点**，不为省钱降级（team-lead 2026-12-04 拍板） |
| `reason_card` | `glm-4-air-250414` | ¥0.5 / 百万 token | 量小、直接给用户看，质量优先 |
| `embedding` | `embedding-3` | ¥0.5 / 百万 token | 唯一的 embedding 模型 |

### 两种计价口径

| provider | 口径 | 公式 |
|---|---|---|
| 智谱 | `flat` 单一价 | `(prompt + completion) / 1e6 × 单价` |
| 千问（百炼） | `split` 输入/输出分档 | 同 DeepSeek；无时段价，恒定单价 |
| DeepSeek | `split` 输入/输出分档 | `prompt / 1e6 × 输入价 + completion / 1e6 × 输出价` |

**千问（阿里云百炼）北京地域原价**（新加坡 / 美东价格更高，取本地域价会低估）：

| 模型 | 类型 | 输入 | 输出 | 输入（命中，仅记录） | 上下文 | 最大输出 |
|---|---|---|---|---|---|---|
| `qwen3.8-flash` | chat | ¥0.8 / M | ¥2.7 / M | ¥0.1 / M | 1M | 128K |
| `qwen3.7-plus` | chat | ¥2 / M | ¥8 / M | ¥0.4 / M | 1M | 128K |
| `qwen4-max` | chat | ¥10 / M | ¥30 / M | — | 1M | 128K（思考 262K） |
| `text-embedding-v4` | embedding | ¥0.5 / M | — | — | 8K | — |
| `qwen3.7-text-embedding` | embedding | ¥0.5 / M | — | — | 128K | — |

- `qwen3.7-plus` 官方按「输入 ≤256K / 256K–1M」分两档（¥2/¥8 vs ¥6/¥24），
  本层**按 ≤256K 档估算**。本项目单次 prompt 远低于 256K，所以估算准确；
  真超过 256K 时估算会偏低（不保守，已在 `note` 里注明）。
- 千问 **chat 和 embedding 都有**，不需要像 DeepSeek 那样把 embedding 单独指回去。
- 百炼**各地域的域名和 API Key 不能混用**：北京 key 打不了新加坡域名。

**DeepSeek 一律按高峰价 + 输入按缓存未命中计价**（保守方向，只会高估不会低估）：

| 模型 | 输入（未命中） | 输出 | 输入（命中，仅记录） | 上下文 | 最大输出 | 并发 |
|---|---|---|---|---|---|---|
| `deepseek-flash` | ¥2 / M | ¥8 / M | ¥0.04 / M | 1M | 384K | 2500 |
| `deepseek-v4-pro` | ¥9 / M | ¥27 / M | ¥0.30 / M | 1M | 384K | 500 |

- **不做时段判断**：高峰 = 北京时间周一至周五（不含中国法定节假日）9:00–12:00、14:00–18:00，
  其余为空闲，空闲价是高峰的一半。维护节假日日历收益极小、错一个就低估成本，所以不算。
  → **空闲时段的真实成本约为本层估算值的一半。**
- **不区分缓存命中**：输入一律按未命中计价。响应里的 `prompt_cache_hit_tokens` 会记进
  `promptCacheHitTokens` 供人工参考，但**不参与 cost 计算**。
- 空闲价存在 `pricing.offPeakReference` 里，**仅供人工对账，禁止用于计价**。

⚠️ `deepseek-chat` / `deepseek-reasoner` 已于 2026-07-24 弃用，`deepseek-v4-flash` 对应模型已下线。
配置这三个 id 会在 `loadConfig()` / `createClient()` 阶段**直接报错**并指出替代品 ——
即使打开了 `LLM_ALLOW_UNREGISTERED_MODELS` 也会拒（那个开关是给「还没核价的新模型」用的，
不是给「已经不能用的模型」用的）。

⚠️ **DeepSeek 没有已登记的 embedding 模型**（官方只有两个 chat 模型）。
现在**不再需要**用未登记模型开关糊过去 —— 把 `embedding` 用途指回智谱即可：

```bash
LLM_PROVIDER=deepseek
LLM_MODEL_DEFAULT=deepseek-flash
LLM_PROVIDER_EMBEDDING=zhipu     # embedding 用智谱 embedding-3，账单可归因
```

如果仍然把 `embedding` 用途留在 DeepSeek 上，配置阶段就会明确报错
（`provider "deepseek" has NO registered embedding model at all`），不会等到调用时才炸。

> ⚠️ **价格随官方调整，需定期核对。** `models.cjs` 里每个模型都有 `priceVerifiedAt` 字段，核对后请更新它。
> 智谱并发按用户等级 V0~V3 限制（如 Flash 档 200/1000/2000/3000）—— **不要假设无限并发**，并发控制留给上层。

## 切 provider

### 智谱（默认）

```bash
LLM_PROVIDER=zhipu
ZHIPU_API_KEY=<key>
```

### DeepSeek

```bash
LLM_PROVIDER=deepseek
DEEPSEEK_API_KEY=<key>
LLM_MODEL_DEFAULT=deepseek-flash          # 覆盖 extract / dialogue / reason_card
LLM_MODEL_EMBEDDING=<未登记的向量模型 id>  # DeepSeek 无已登记 embedding 模型
LLM_ALLOW_UNREGISTERED_MODELS=true        # 仅为了让上面这行 embedding 生效
```

DeepSeek 的模型**已登记价格**（`deepseek-flash` / `deepseek-v4-pro`），chat 用途不需要开未登记开关。
但它**没有已登记的 embedding 模型**，且**没有内置默认路由** —— 4 个用途都必须显式指定。
默认路由留空是故意的：切 provider 有成本后果，不该由一个默认值悄悄发生。

### 千问（阿里云百炼）

```bash
LLM_PROVIDER=qwen
DASHSCOPE_API_KEY=<key>     # 百炼控制台 → API Key（**按地域**，北京 key 只打北京域名）
DASHSCOPE_BASE_URL=         # 可选，默认北京 https://dashscope.aliyuncs.com/compatible-mode/v1
```

千问**自带完整内置默认路由**（extract→`qwen3.8-flash`、dialogue/reason_card→`qwen3.7-plus`、
embedding→`text-embedding-v4`），所以只设 `LLM_PROVIDER` + key 就能整体跑起来，不用逐个指定用途。
想省钱/提升质量再用 `LLM_MODEL_<用途>` 或 `LLM_MODEL_DEFAULT` 覆盖。

### 本地模型（OpenAI 兼容端点）

```bash
LLM_PROVIDER=local
LOCAL_LLM_BASE_URL=http://127.0.0.1:8000/v1
LOCAL_LLM_API_KEY=                       # 本地服务不校验鉴权时留空
LLM_MODEL_DEFAULT=<本地 chat 模型 id>
LLM_MODEL_EMBEDDING=<本地 embedding 模型 id>
LLM_ALLOW_UNREGISTERED_MODELS=true
```

base url 必须是 **HTTPS**，或 **loopback（`localhost` / `127.0.0.1` / `[::1]`）上的 HTTP**。
远程明文 HTTP 会在 `loadConfig()` 阶段直接抛错（与 `backend/matching/supabase.cjs` 的守卫一致）。

### 未知模型 id 的处理

路由到 `models.cjs` 里没有的 model id 时，**默认直接报错**，不发请求、不花钱。
这是为了防止把没核过价的模型悄悄用上，导致账单不可归因。

确实要用（例如 DeepSeek / 本地模型）时：

- 正解：把模型连同**核实过的单价**登记进 `models.cjs`；
- 临时：设 `LLM_ALLOW_UNREGISTERED_MODELS=true` 放行，此时这些调用的 `cost_cny` 记为 `null`（**不是 0**），`priced=false`，汇总里计入 `unpricedCalls`。

## 运行时 override（后台切换 provider / 档位）

`loadConfig(env, overrides)` 接受第二个参数，用于后台在**不改环境变量、不重启进程**的前提下切换：

```js
const { loadConfig, toPublicView } = require('./backend/llm/config.cjs');

// overrides 由调用方从数据库（如 public.app_config 的 llm.overrides 键）读出后传入
const config = loadConfig(process.env, {
  provider: 'deepseek',
  routes: { extract: 'deepseek-chat', dialogue: 'deepseek-chat', reason_card: 'deepseek-chat', embedding: 'deepseek-embedding' },
});

const view = toPublicView(config); // 脱敏，可直接给浏览器
```

规则：

- **只允许 `provider` 与 `routes` 两个键。** 传入 `apiKey` / `baseUrl` / `budgetCny` / `timeoutMs` /
  `allowUnregisteredModels` 会直接抛错 —— 密钥、预算、安全开关只能来自部署环境，不能被后台写进数据库后生效。
- override 与 env 走**完全相同**的校验：未知模型、provider 与模型归属不一致、chat/embedding 类型不匹配、
  目标 provider 没配 key，全部抛错。**不会**因为来自后台就放宽。
- 优先级：`override` > `LLM_MODEL_<用途>` > `LLM_MODEL_DEFAULT`（仅 chat） > provider 内置默认。
  `routeSources[purpose]` 会标出实际来源（`'override'` / `'builtin'` / 环境变量名）。
- `loadConfig()` **会抛错**（env 缺失或不合法时）。后台适配层必须 try/catch，不能假设它一定返回。
- llm 层**不读数据库**：`overrides` 从哪来由调用方决定（保持单测不需要 DB）。

`toPublicView(config)` 返回 `{ provider, purposes: { <用途>: { provider, model, source, priced } }, hasApiKey, baseUrlConfigured, timeoutMs, maxRetries, budgetCny, budgetCapped, allowUnregisteredModels }`。
**它不含 apiKey 与 baseUrl 的值**，可以放心返回给浏览器。`priced: false` 表示该模型未在 `models.cjs` 登记价格，`cost_cny` 会是 `null`。

### `toPublicView(config)` —— 给后台 / 浏览器的脱敏视图

```js
{
  defaultProvider: 'deepseek',
  providers: {                       // 只含实际被引用的 provider；**不含 baseUrl / apiKey 的值**
    deepseek: {
      hasApiKey: true, baseUrlConfigured: true,
      // 只给环境变量**名**，不给值 —— 后台要提示「缺哪个 key」就必须知道名字
      apiKeyEnv: 'DEEPSEEK_API_KEY', baseUrlEnv: 'DEEPSEEK_BASE_URL',
    },
    zhipu: {
      hasApiKey: true, baseUrlConfigured: true,
      apiKeyEnv: 'ZHIPU_API_KEY', baseUrlEnv: 'ZHIPU_BASE_URL',
    },
  },
  purposes: {
    extract:     { provider: 'deepseek', model: 'deepseek-flash', source: 'LLM_MODEL_DEFAULT', priced: true },
    dialogue:    { provider: 'deepseek', model: 'deepseek-flash', source: 'LLM_MODEL_DEFAULT', priced: true },
    reason_card: { provider: 'deepseek', model: 'deepseek-flash', source: 'LLM_MODEL_DEFAULT', priced: true },
    embedding:   { provider: 'zhipu',    model: 'embedding-3',    source: 'builtin',            priced: true },
  },
  timeoutMs, totalTimeoutMs, maxRetries,
  budgetCny, budgetCapped,
  budgetMaxUnpricedCalls, budgetMaxUnpricedCallsCapped,
  allowUnregisteredModels
}
```

`source` 取值：`'builtin'` / `'override'` / `'LLM_MODEL_<用途>'` / `'LLM_MODEL_DEFAULT'`。
`priced: false` = 该模型未在 `models.cjs` 登记价格，`cost_cny` 会是 `null` —— UI 上请标出来，别显示成 0。

### `toPublicError(error)` —— 给前端的错误视图（**白名单式**）

返回 `{ kind, message, retryable }`，只有这三个字段（不返回 stack / cause / 任何结构化 payload）。

**实现是白名单式，不是抹除式。** 对外 `message` 的主体是本层按 `kind` 生成的固定模板
（如 `LLM 配置校验失败`），再从原始错误里**只提取白名单 token** 附加上去；
其余内容（无论多像无害的散文）一律丢弃，不做任何"原样透出"。

为什么不用抹除式（把已知危险模式替换成占位符）：**抹除式漏一个模式就泄露** ——
内部路径、URL、栈、cause 链、第三方库自带的文件名不可能穷举。白名单式失败时是保守的：
漏配一个模式的后果是「信息变少」（运维去看服务端日志里的原始 message），而不是「信息泄露」。

白名单内容（对操作者有行动价值，且本身不是敏感信息）：

| 类别 | 规则 | 例 |
|---|---|---|
| 环境变量**名** | 精确匹配本层读取的 14 个固定名 + 每个用途 2 个动态名 | `ZHIPU_API_KEY`、`LLM_MODEL_REASON_CARD` |
| 受控词表 | `ERROR_KINDS` / `ENDPOINT_VALUES` / `PURPOSES` / `KNOWN_PROVIDERS` | `zhipu`、`chat/completions`、`timeout` |
| 已登记 model id | `MODELS` + `DEPRECATED_MODEL_IDS` 的键 | `glm-4-air-250414`、`deepseek-chat` |
| 未登记 model id | 形状受限：**无点、无斜杠、无冒号**，且必须含数字或 `-` `_` | `gpt-4o` ✓ / `models.cjs` ✗ / `internal-llm.corp.example.com` ✗ |
| 纯整数 | `^(0\|[1-9][0-9]{0,8})$` | `400`、`8000` |

优先级：环境变量名 > 受控词表 > 已登记 model id > 未登记 model id > 整数；最多 12 个 token。

两个刻意的安全设计：

- **不在 `=` 上切分**。`ZHIPU_API_KEY=sk-live-xxx` 若按 `=` 切开，右半段 `sk-live-xxx`
  会通过 model id 形状规则 → 泄露凭据。所以含 `=` 的 token 只在**左半段是已知环境变量名**时
  收下左半段，右半段整段丢弃。
- **只剥首尾标点**，内部的 `:` `/` `.` 一律保留 → `host:8080`、`a/b`、`x.cjs`
  整体被拒，不会被切碎后蒙混过关。

**诚实记录的残留风险**：形如 `internal-llm` 的**裸** token（无点、无斜杠）会通过形状规则。
它不是路径、不是 URL、不是凭据，但确实是内部命名；且需要它出现在原始 message 里才会被提取。
完整主机名 / 路径形态一律被拒。

## 记账与预算

`usage.cjs` 对每次调用（成功 **和** 失败）写入一条明细：

```js
{
  at, purpose, provider, model, endpoint,
  status: 'ok' | 'error', errorKind,
  promptTokens, completionTokens, totalTokens,
  costCny,        // 估算成本（人民币）；未核价模型与失败调用为 null
  priced,         // costCny 是否可用
  latencyMs, attempts, requestId
}
```

计价口径：智谱定价表给的是「每百万 token」单一价（不区分输入/输出），
因此 `costCny = (promptTokens + completionTokens) / 1e6 × 单价`。

**失败调用的 `costCny` 记为 `null`，不是 0** —— 超时 / 429 / 5xx 时上游可能已经计费，也可能没有，
我们拿不到 usage，无法判断，所以不冒充免费。

### 预算开关（两道熔断，**或**关系）

| 环境变量 | 未设 / 空（**当前默认**） | 设了值 |
|---|---|---|
| `LLM_BUDGET_CNY` | **不封顶**，永不熔断；但记账照常 | 累计估算成本 ≥ 该值时，后续调用在**发请求前**被拒绝 |
| `LLM_BUDGET_MAX_UNPRICED_CALLS` | **不限制** | 未计价调用数 ≥ 该值时，后续调用在**发请求前**被拒绝 |

两者任一成立即熔断，都抛 `LlmError(kind='budget_exceeded')`。
`usage.overBudgetReason()` 返回 `'cost'` / `'unpriced_calls'` / `null`，
client 用它区分文案：**未计价超限时 message 明确写「unpriced-call limit exceeded …
NOT a cost-budget breach」**，避免运维看到「成本远低于预算却被熔断」时误判成记账 bug。

#### 为什么需要第二道闸

成本熔断只累加 `cost_cny` 非 null 的调用。而 `cost_cny` 为 null 的有两类：
失败调用（超时 / 429 / 5xx）与**未登记价格的模型**（DeepSeek / 本地模型在登记前）。
它们完全不计入成本 —— 也就是**未核价模型可以无限调用而永不触发成本熔断**，
正式公司一旦设 `LLM_BUDGET_CNY` 就会预算失控，而且是最坏的那种：
花的钱最多、偏偏一分没记账。

两个错误解法都排除了：

- 把 `null` 当 0 计入 → 失败调用伪装成免费，污染成本统计
- 让未核价模型直接报错 → 堵死 per-purpose provider 路由（DeepSeek 没有 embedding 模型）

所以正确解法是**独立计数维度**，不是把 null 折算成假价格。

`LLM_BUDGET_MAX_UNPRICED_CALLS` 必须是**纯十进制整数**（`'1e3'` / `'1.5'` / `'-1'` 都会被拒）：
`Number('1e3')` = 1000 会被 `isInteger` 放行，运维写科学计数法却以为设了 1 次、
实际是 1000 次 —— 静默放大上限比报错更糟。

`usage.summary()` 返回按 purpose / model 的聚合，含 `totalCostCny`、`unpricedCalls`、
`unpricedOkCalls`、`unpricedErrorCalls`、`budgetMaxUnpricedCalls`、
`remainingUnpricedCalls`、`overBudget`、`overBudgetReason`，
让运维后台能直接看到「有多少调用没记账」。

sink 默认失败即抛错（`sinkFailureMode: 'throw'`）：宁可让调用失败，也不静默丢账。
确实需要「记账失败不影响主流程」时显式传 `sinkFailureMode: 'ignore'`。

## 超时与重试

| 情况 | 错误 kind | 是否重试 |
|---|---|---|
| 超时（单次尝试或总时长） | `timeout` | **否** |
| HTTP 429 | `rate_limited` | 是（优先遵守 `Retry-After`，上限 30s） |
| HTTP 5xx | `server_error` | 是（指数退避 500ms → 1s → 2s + 抖动） |
| 网络错误 | `network` | 是 |
| HTTP 4xx（非 429） | `client_error` | **否** |
| 200 但响应体不可用 | `invalid_response` | **否** |
| 未知 / 已弃用模型 id | `unknown_model` | 否（发请求前就失败） |
| 预算超限 | `budget_exceeded` | 否（发请求前就失败） |

**两层超时：**

| 变量 | 默认 | 覆盖范围 |
|---|---|---|
| `LLM_TIMEOUT_MS` | 8000 | **单次 HTTP 尝试** |
| `LLM_TOTAL_TIMEOUT_MS` | 8000 | **首次尝试 + 全部重试 + 退避等待**的总墙钟 |

项目文档要求「单轮 LLM 调用超时 8s」，所以总时长默认也是 8000。
超了抛 `kind='timeout'`。**退避等待前会先检查剩余时间**：不够完成下一次尝试就直接按 timeout 失败，
不开一个注定跑不完的请求；单次尝试的超时也会被剩余总预算裁剪（`min(LLM_TIMEOUT_MS, 剩余)`）。

`LLM_MAX_RETRIES`（默认 `2`，范围 0~5）指重试次数，不含首次尝试。

## 落库契约对齐（supabase/p3_admin）

表名与列名归 db-auth，llm 层不碰数据库，只把 entry 交给注入的 sink。
`usage.cjs` 的 entry 与 `public.llm_usage` / `p3_record_llm_usage` 的对应关系：

| entry 字段 | 表列 / RPC 参数 | 说明 |
|---|---|---|
| `requestId` | `request_id` / `p_request_id` | 幂等唯一键。**永不为空** —— 缺省自动生成 UUID，所以幂等去重始终生效 |
| `userId` | `user_id` / `p_user_id` | 可空，无外键 |
| `purpose` / `provider` / `model` | 同名 | |
| `endpoint` | `endpoint` / `p_endpoint` | 只允许 `chat/completions` / `embeddings` |
| `promptTokens` / `completionTokens` | `prompt_tokens` / `p_prompt_tokens` 等 | |
| `totalTokens` | `total_tokens` / `p_total_tokens` | **恒等于 prompt + completion**（表上有 CHECK 约束） |
| `costCny` | `cost_cny` / `p_cost_cny` | **可为 NULL**，见下 |
| `priced` | `priced` / `p_priced` | 恒等于 `costCny !== null` |
| `status` | `status` / `p_status` | 只有 `'ok'` / `'error'` |
| `errorKind` | `error_kind` / `p_error_kind` | 取值见 `models.cjs` 的 `ERROR_KINDS` |
| `latencyMs` | `latency_ms` / `p_latency_ms` | |
| `attempts` | `attempts` / `p_attempts` | ≥ 1，含重试的实际请求次数 |
| `at` | `created_at` / `p_created_at` | ISO 字符串 |
| `reportedTotalTokens` / `promptCacheHitTokens` / `promptCacheMissTokens` / `providerRequestId` | （表里没有） | sink 适配层可丢弃 |

### 两个纯函数

```js
const { toLedgerRow, assertLedgerInvariants } = require('./backend/llm/usage.cjs');

const row = toLedgerRow(entry);          // → p3_record_llm_usage 的 p_* 参数
const problems = assertLedgerInvariants(row);  // → 违反的 check 约束；空数组 = 通过
```

`assertLedgerInvariants()` 在落库前把 p3_admin 的全部 check 约束跑一遍
（status 取值、`(status='ok') = (error_kind is null)`、error_kind 取值、endpoint 取值、
`total_tokens` 求和、`(cost_cny is not null) = priced`、`cost_cny >= 0`、`attempts >= 1`、
`latency_ms >= 0`）。**建议 sink 适配层在调 RPC 前先调它** —— sink 抛错会让整个 LLM 调用失败，
提前拦能给出可读的报错。

`buildEntry` 自身已经保证 error 行必带合法 `errorKind`、ok 行不带、endpoint 合法，
所以本层产出的 entry 不会违反约束（有单测遍历所有 entry 形状验证）。

⚠️ 这两个函数是 p3_admin 契约的**镜像**：那边改参数名或 check 约束时必须同步改这里。

**`cost_cny` 为 NULL 的两种情况**（不是「暂时没数据」，是语义上就是 NULL）：
1. 失败调用 —— 拿不到 usage，上游可能已计费也可能没有，不记 0 冒充免费；
2. 未登记价格的模型。

db-auth 已把 `cost_cny` 改为可空并加了 `priced` 列。

## 明确未实现 / 未验证

- **没有任何真实网络调用被验证过**：单测全部用注入的 fake fetch。真实智谱 / DeepSeek / 本地端点的
  响应形状、鉴权、限流行为均**未验证**。
- **DeepSeek 的计价完全基于 team-lead 提供的定价页数字**，本层未独立核对；`cost_cny` 是估算，不是账单。
  真实成本在空闲时段约为估算值的一半（因为本层一律按高峰价）。
- **并发限流未实现**：本层不做 429 的并发自适应，上层需要自己控并发。
  `models.cjs` 里的 `concurrencyLimit` 只是记录（智谱按 V0~V3 分级，本层没有该信息）。
- **不做流式**（`stream: true`）：当前只支持一次性返回。
- **不做请求级取消**：调用方无法传入自己的 `AbortSignal`。
- **不做 token 预估**：不会在发请求前检查 messages 是否超出上下文窗口。

## 已知限制

- **预算熔断只看累计成本**，不预判单次调用成本。
  未计价调用（`cost_cny` 为 null）不计入成本累计 —— 这一条已由第二道闸
  `LLM_BUDGET_MAX_UNPRICED_CALLS` 补上（见「预算开关」）。**仍需注意**：
  该闸只在**每次调用结束后**才计数，是「事后熔断」，不是「事前预估」。
  即：上限设 10 时，第 11 次调用会在发请求前被拒，但**前 10 次已经真的花掉了钱**。
  想真正事前拦截需要给未核价模型登记价格。
- **9 个 errorKind 里只有 6 个会出现在 `llm_usage` 行里**：`config` / `unknown_model` /
  `budget_exceeded` 是发请求**之前**的拒绝（没有请求、没有 token、没有可归因成本），本层不写行。
  运维看板不要为这三种值建指标。
