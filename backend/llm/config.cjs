'use strict';

/**
 * 纯环境变量读取 + 校验。不做任何网络调用，不读文件，方便单测注入 env。
 *
 * 设计约束：
 *  - 密钥只从 env 读（OpenMinds 由加密供应商设置并入 env），缺失就抛错，绝不给默认值
 *  - base url 必须是 HTTPS，或 loopback 上的 HTTP（本地推理服务）
 *  - LLM_BUDGET_CNY 默认空 = 不封顶；设了值才启用熔断。但「不封顶」不等于「不记账」，
 *    记账由 usage.cjs 无条件执行。
 *  - **路由是 per-purpose 的 `{ provider, model }`**：chat 用途可以走 DeepSeek，
 *    embedding 同时走智谱。混合 provider 是必然需求（DeepSeek / 本地模型都可能没有
 *    embedding 模型），不是可选优化。
 */

const {
  MODELS,
  KNOWN_PROVIDERS,
  PURPOSES,
  PURPOSE_KIND,
  PRICE_NOTE,
  routeEnvName,
  isRegistered,
  isDeprecated,
  unknownModelHint,
} = require('./models.cjs');

const DEFAULT_ZHIPU_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
// 阿里云百炼（DashScope）OpenAI 兼容模式。base_url 已含 /compatible-mode/v1，
// 客户端用 `new URL('chat/completions', base + '/')` 拼接，所以这里**可以**带路径。
// 北京地域；新加坡用 https://dashscope-intl.aliyuncs.com/compatible-mode/v1，
// 各地域 API Key 不能混用，需要时用 DASHSCOPE_BASE_URL 覆盖。
const DEFAULT_QWEN_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
// 单次 HTTP 尝试超时。真实中文长回答（glm-4-air）常见 8~15s，中转/高峰时段可达 20s+；
// 给到 30s 覆盖绝大多数长回答，避免用户侧「模型服务暂不可用，请重试」。
const DEFAULT_TIMEOUT_MS = 30000;
// 首次尝试 + 全部重试 + 退避的总墙钟上限。必须 ≥ 单次超时，否则第一次尝试都跑不满。
// 注意：超时本身不重试（client.cjs 的 isRetryable 不含 timeout），所以只有 429/5xx/
// 网络等「快速失败」才会走到重试，45s 容纳一次完整尝试 + 若干次快速重试。
const DEFAULT_TOTAL_TIMEOUT_MS = 45000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_ALLOWED_RETRIES = 5;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * provider 定义。apiKeyRequired=false 的（local）允许空 key。
 * 注意：deepseek / local 没有内置默认模型，必须显式配置。
 * 默认路由留空是故意的 —— 切 provider 有成本后果，不该由一个默认值悄悄发生。
 */
const PROVIDERS = Object.freeze({
  zhipu: Object.freeze({
    baseUrlEnv: 'ZHIPU_BASE_URL',
    apiKeyEnv: 'ZHIPU_API_KEY',
    defaultBaseUrl: DEFAULT_ZHIPU_BASE_URL,
    apiKeyRequired: true,
    defaultRoutes: Object.freeze({
      extract: 'glm-4-flash-250414',
      // 分身对话是核心体验、也是演示重点，不为省钱降级（team-lead 2026-12-04 拍板）
      dialogue: 'glm-4-air-250414',
      // 双分身对话拆两次调用：内层判断 + 外层表达，复用 dialogue 模型档位
      dialogue_judge: 'glm-4-air-250414',
      dialogue_express: 'glm-4-air-250414',
      reason_card: 'glm-4-air-250414',
      embedding: 'embedding-3',
    }),
  }),
  deepseek: Object.freeze({
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    defaultBaseUrl: DEFAULT_DEEPSEEK_BASE_URL,
    apiKeyRequired: true,
    defaultRoutes: Object.freeze({}),
  }),
  // 千问：chat 与 embedding 都有，所以 defaultRoutes 给了完整一套。
  // 变量名沿用阿里云官方约定（DASHSCOPE_API_KEY），避免运维再记一套名字。
  qwen: Object.freeze({
    baseUrlEnv: 'DASHSCOPE_BASE_URL',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    defaultBaseUrl: DEFAULT_QWEN_BASE_URL,
    apiKeyRequired: true,
    defaultRoutes: Object.freeze({
      extract: 'qwen3.8-flash',
      dialogue: 'qwen3.7-plus',
      // 两次调用的两个新档位：跟 dialogue 同档，保证切到 qwen 时仍可「零 env」启动
      dialogue_judge: 'qwen3.7-plus',
      dialogue_express: 'qwen3.7-plus',
      reason_card: 'qwen3.7-plus',
      embedding: 'text-embedding-v4',
    }),
  }),
  local: Object.freeze({
    baseUrlEnv: 'LOCAL_LLM_BASE_URL',
    apiKeyEnv: 'LOCAL_LLM_API_KEY',
    defaultBaseUrl: null,
    apiKeyRequired: false,
    defaultRoutes: Object.freeze({}),
  }),
  // AMD Radeon 开发者平台（OpenAI 兼容聚合端点，提供 DeepSeek / Qwen / GLM 等）。
  // 密钥只走环境变量 LLM_API_KEY_AMD，绝不入库。
  amd: Object.freeze({
    baseUrlEnv: 'AMD_BASE_URL',
    apiKeyEnv: 'LLM_API_KEY_AMD',
    defaultBaseUrl: 'https://developer.amd.com.cn/radeon/api/v1',
    apiKeyRequired: true,
    defaultRoutes: Object.freeze({
      extract: 'Qwen3.8-Flash-Next',
      dialogue: 'Qwen3.8-Flash-Next',
      // 两次调用的两个新档位：跟 dialogue 同档（聚合端点只有一个已登记 chat 模型）
      dialogue_judge: 'Qwen3.8-Flash-Next',
      dialogue_express: 'Qwen3.8-Flash-Next',
      reason_card: 'Qwen3.8-Flash-Next',
    }),
  }),
  // 腾讯 TokenHub（OpenAI 兼容聚合端点）。key1/key2 各自有额度，故拆成两个 provider：
  // tokenhub 可作主 provider 路由，tokenhub2 只用于故障转移链（同一批模型）。
  tokenhub: Object.freeze({
    baseUrlEnv: 'TOKENHUB_BASE_URL',
    apiKeyEnv: 'LLM_API_KEY_TOKENHUB',
    defaultBaseUrl: 'https://tokenhub.tencentmaas.com/v1',
    apiKeyRequired: true,
    defaultRoutes: Object.freeze({
      extract: 'minimax-m2.7',
      dialogue: 'minimax-m2.7',
      dialogue_judge: 'minimax-m2.7',
      dialogue_express: 'minimax-m2.7',
      reason_card: 'minimax-m2.7',
    }),
  }),
  tokenhub2: Object.freeze({
    baseUrlEnv: 'TOKENHUB_BASE_URL',
    apiKeyEnv: 'LLM_API_KEY_TOKENHUB2',
    defaultBaseUrl: 'https://tokenhub.tencentmaas.com/v1',
    apiKeyRequired: true,
    // 只作为备用路由的第二个 key，不绑定任何用途的默认模型
    defaultRoutes: Object.freeze({}),
  }),
  tokenhub3: Object.freeze({
    baseUrlEnv: 'TOKENHUB_BASE_URL',
    apiKeyEnv: 'LLM_API_KEY_TOKENHUB3',
    defaultBaseUrl: 'https://tokenhub.tencentmaas.com/v1',
    apiKeyRequired: true,
    // 第三个 key，同样只用于故障转移链
    defaultRoutes: Object.freeze({}),
  }),
  openminds: Object.freeze({
    baseUrlEnv: 'OPENMINDS_BASE_URL',
    apiKeyEnv: 'LLM_API_KEY_OPENMINDS',
    defaultBaseUrl: 'https://openminds.one/v1',
    apiKeyRequired: true,
    settingsManaged: true,
    wireApi: 'responses',
    headers: Object.freeze({ 'x-openai-actor-authorization': 'local-image-extension' }),
    defaultRoutes: Object.freeze({
      extract: 'gpt-6.1-sol',
      dialogue: 'gpt-6.1-sol',
      dialogue_judge: 'gpt-6.1-sol',
      dialogue_express: 'gpt-6.1-sol',
      reason_card: 'gpt-6.1-sol',
    }),
  }),
});

/** provider 自身的端点路径（OpenAI 兼容）。 */
const ENDPOINTS = Object.freeze({
  chat: 'chat/completions',
  embedding: 'embeddings',
});

/**
 * 运行时 override 允许的键。
 * **故意不含** apiKey / baseUrl / budgetCny / timeoutMs / allowUnregisteredModels：
 * 密钥、预算、安全开关只能来自部署环境，不能被后台写进数据库后生效。
 */
const ALLOWED_OVERRIDE_KEYS = Object.freeze(['provider', 'routes']);

/** override.routes[purpose] 允许的键。 */
const ALLOWED_ROUTE_KEYS = Object.freeze(['provider', 'model']);

function fail(message) {
  throw new Error(`[llm/config] ${message}`);
}

function readString(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === null) return '';
  return String(raw).trim();
}

function parseBoolean(raw, name) {
  const value = readString({ [name]: raw }, name).toLowerCase();
  if (value === '') return false;
  if (['true', '1', 'yes', 'on'].includes(value)) return true;
  if (['false', '0', 'no', 'off'].includes(value)) return false;
  fail(`${name} must be a boolean (true/false/1/0), got ${JSON.stringify(raw)}`);
}

function assertSafeBaseUrl(rawUrl, envName) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    fail(`${envName} is not a valid URL: ${JSON.stringify(rawUrl)}`);
  }
  const isLoopbackHttp =
    url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== 'https:' && !isLoopbackHttp) {
    fail(`${envName} must use HTTPS outside loopback, got ${JSON.stringify(rawUrl)}`);
  }
  return rawUrl.replace(/\/+$/, '');
}

/** base_url 是否落在 loopback 上的 HTTP（本地推理服务，允许免 key）。 */
function isLoopbackUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * 由注册表条目构造动态 provider 定义。**绝不包含密钥** —— api_key 只从
 * `LLM_API_KEY_<NAME大写>` 读（红线）；base_url 可回退 `LLM_BASE_URL_<NAME大写>`。
 * apiKeyRequired 置 null：动态 provider 是否免 key 由 base_url 是否 loopback 决定。
 */
function buildDynamicSpec(entry) {
  const name = entry.name;
  return Object.freeze({
    baseUrlEnv: `LLM_BASE_URL_${name.toUpperCase()}`,
    apiKeyEnv: `LLM_API_KEY_${name.toUpperCase()}`,
    defaultBaseUrl: typeof entry.base_url === 'string' ? entry.base_url.trim() || null : null,
    apiKeyRequired: null,
    defaultRoutes: Object.freeze({}),
    dynamic: true,
    proxy: typeof entry.proxy === 'string' ? entry.proxy.trim() || null : null,
  });
}

function parseTimeoutMs(env) {
  const raw = readString(env, 'LLM_TIMEOUT_MS');
  if (raw === '') return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    fail(`LLM_TIMEOUT_MS must be a positive integer (ms), got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * 总墙钟上限（首次尝试 + 全部重试 + 退避等待）。
 * 必须 ≥ 单次超时，否则第一次尝试都跑不满；默认 30s 覆盖一次完整长回答 + 若干次快速重试。
 */
function parseTotalTimeoutMs(env) {
  const raw = readString(env, 'LLM_TOTAL_TIMEOUT_MS');
  if (raw === '') return DEFAULT_TOTAL_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    fail(`LLM_TOTAL_TIMEOUT_MS must be a positive integer (ms), got ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseMaxRetries(env) {
  const raw = readString(env, 'LLM_MAX_RETRIES');
  if (raw === '') return DEFAULT_MAX_RETRIES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > MAX_ALLOWED_RETRIES) {
    fail(
      `LLM_MAX_RETRIES must be an integer between 0 and ${MAX_ALLOWED_RETRIES}, got ${JSON.stringify(raw)}`
    );
  }
  return value;
}

/** 空 = 不封顶（返回 null）。设了值才启用熔断。 */
function parseBudgetCny(env) {
  const raw = readString(env, 'LLM_BUDGET_CNY');
  if (raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    fail(`LLM_BUDGET_CNY must be a non-negative number when set, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * 空 = 不限制（返回 null）。设了值才启用「未计价调用数」熔断。
 *
 * 为什么需要第二道闸：成本熔断只累加 `cost_cny` 非 null 的调用。未核价模型
 * （DeepSeek / 本地模型在登记价格前）与全部失败调用的 cost_cny 都是 null，
 * 于是它们**完全不计入成本** —— 未核价模型可以无限调用而永不触发成本熔断，
 * 也就是「花的钱最多、偏偏一分没记账」。
 *
 * 所以把 null 折算成假价格是错的（失败调用会伪装成免费，污染成本统计），
 * 让未核价模型直接报错也是错的（会堵死 per-purpose provider 路由）。
 * 正确解法是**独立计数维度**。
 *
 * @param {Record<string, string|undefined>} env
 * @returns {number|null} null = 不限制
 */
function parseBudgetMaxUnpricedCalls(env) {
  const raw = readString(env, 'LLM_BUDGET_MAX_UNPRICED_CALLS');
  if (raw === '') return null;
  // 只接受纯十进制数字串。不走 Number()：它会把 '1e3' / '0x10' / ' 12 ' 都当成合法数字，
  // 运维在 env 里写科学计数法却以为设了 1 次，实际是 1000 次 —— 静默放大上限比报错更糟。
  if (!/^[0-9]+$/.test(raw)) {
    fail(
      'LLM_BUDGET_MAX_UNPRICED_CALLS must be a non-negative integer when set, ' +
        `got ${JSON.stringify(raw)}`
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    fail(
      'LLM_BUDGET_MAX_UNPRICED_CALLS is too large to be a safe integer, ' +
        `got ${JSON.stringify(raw)}`
    );
  }
  return value;
}

function assertKnownProvider(providerName, envName, known) {
  if (!known.has(providerName)) {
    fail(
      `${envName} must be one of ${Array.from(known).sort().join(', ')}, got ${JSON.stringify(providerName)}`
    );
  }
}

/** 某 provider 下已登记的指定类型模型 id 列表。 */
function registeredModelsFor(providerName, kind) {
  return Object.values(MODELS)
    .filter(spec => spec.provider === providerName && spec.kind === kind)
    .map(spec => spec.id);
}

/**
 * 校验运行时 override（来自后台 / app_config）。
 *
 * `routes[purpose]` 接受两种形状（向后兼容）：
 *   - 字符串：只覆盖 model，provider 沿用 env
 *   - 对象 `{ provider?, model? }`：可单独覆盖 provider 或 model
 *
 * @param {unknown} overrides
 * @returns {{provider: string, routes: Record<string, {provider: string, model: string}>}}
 */
function normalizeOverrides(overrides) {
  if (overrides === null || overrides === undefined) return { provider: '', routes: {} };
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    fail('overrides must be a plain object');
  }
  const unknownKeys = Object.keys(overrides).filter(key => !ALLOWED_OVERRIDE_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    fail(
      `overrides may only contain ${ALLOWED_OVERRIDE_KEYS.join(', ')}; ` +
        `rejected: ${unknownKeys.join(', ')}. Secrets, base urls, budget and safety flags are env-only.`
    );
  }

  const provider =
    overrides.provider === undefined || overrides.provider === null
      ? ''
      : String(overrides.provider).trim();

  const routes = {};
  const rawRoutes = overrides.routes;
  if (rawRoutes !== undefined && rawRoutes !== null) {
    if (typeof rawRoutes !== 'object' || Array.isArray(rawRoutes)) {
      fail('overrides.routes must be a plain object of purpose -> model id or { provider, model }');
    }
    for (const [purpose, value] of Object.entries(rawRoutes)) {
      if (!PURPOSES.includes(purpose)) {
        fail(`overrides.routes has unknown purpose ${JSON.stringify(purpose)}. Known: ${PURPOSES.join(', ')}`);
      }
      const entry = { provider: '', model: '' };
      if (typeof value === 'string') {
        entry.model = value.trim();
      } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const badKeys = Object.keys(value).filter(key => !ALLOWED_ROUTE_KEYS.includes(key));
        if (badKeys.length > 0) {
          fail(
            `overrides.routes.${purpose} may only contain ${ALLOWED_ROUTE_KEYS.join(', ')}; ` +
              `rejected: ${badKeys.join(', ')}`
          );
        }
        if (value.provider !== undefined && value.provider !== null) {
          entry.provider = String(value.provider).trim();
        }
        if (value.model !== undefined && value.model !== null) {
          entry.model = String(value.model).trim();
        }
      } else if (value !== null && value !== undefined) {
        fail(
          `overrides.routes.${purpose} must be a model id string or { provider, model }, ` +
            `got ${JSON.stringify(value)}`
        );
      }
      if (entry.provider || entry.model) routes[purpose] = entry;
    }
  }

  return { provider, routes };
}

/**
 * 解析单个用途的 provider + model，并做完整校验。
 *
 * provider 优先级：override.routes[p].provider > LLM_PROVIDER_<用途> > LLM_PROVIDER > 'zhipu'
 * model 优先级：  override.routes[p].model   > LLM_MODEL_<用途>
 *              > LLM_MODEL_DEFAULT（仅 chat 用途，且仅当本用途 provider === 默认 provider）
 *              > provider 内置默认
 */
function resolveRoute({
  env,
  purpose,
  defaultProvider,
  overrideRoute,
  allowUnregistered,
  known,
  specFor,
}) {
  const kind = PURPOSE_KIND[purpose];
  const providerEnvName = `LLM_PROVIDER_${purpose.toUpperCase()}`;
  const modelEnvName = routeEnvName(purpose);

  let providerName;
  let providerSource;
  if (overrideRoute && overrideRoute.provider) {
    providerName = overrideRoute.provider;
    providerSource = `overrides.routes.${purpose}.provider`;
  } else if (readString(env, providerEnvName)) {
    providerName = readString(env, providerEnvName);
    providerSource = providerEnvName;
  } else {
    providerName = defaultProvider;
    providerSource = 'LLM_PROVIDER';
  }
  assertKnownProvider(providerName, providerSource, known);

  const spec = specFor(providerName);
  let modelId = (overrideRoute && overrideRoute.model) || '';
  let source = 'override';

  if (!modelId) {
    modelId = readString(env, modelEnvName);
    source = modelEnvName;
  }
  // LLM_MODEL_DEFAULT 只作用于「默认 provider 的 chat 用途」，
  // 避免把一个 provider 的模型名悄悄安到另一个 provider 上。
  if (!modelId && kind === 'chat' && providerName === defaultProvider) {
    const chatDefault = readString(env, 'LLM_MODEL_DEFAULT');
    if (chatDefault) {
      modelId = chatDefault;
      source = 'LLM_MODEL_DEFAULT';
    }
  }
  if (!modelId && spec.defaultRoutes[purpose]) {
    modelId = spec.defaultRoutes[purpose];
    source = 'builtin';
  }

  if (!modelId) {
    const alternatives = registeredModelsFor(providerName, kind);
    if (alternatives.length === 0) {
      fail(
        `Purpose "${purpose}" needs a ${kind} model, but provider "${providerName}" has NO ` +
          `registered ${kind} model at all. Either point this purpose at another provider ` +
          `(LLM_PROVIDER_${purpose.toUpperCase()}=<provider>), register a ${kind} model for ` +
          `${providerName} in backend/llm/models.cjs, or set ${modelEnvName} to an unregistered ` +
          `id with LLM_ALLOW_UNREGISTERED_MODELS=true (its cost_cny will be null). ${PRICE_NOTE}.`
      );
    }
    fail(
      `No model configured for purpose "${purpose}" with provider "${providerName}". ` +
        `Set ${modelEnvName}${kind === 'chat' ? ' (or LLM_MODEL_DEFAULT)' : ''}. ` +
        `Registered ${kind} models for ${providerName}: ${alternatives.join(', ')}.`
    );
  }

  if (isRegistered(modelId)) {
    const model = MODELS[modelId];
    if (model.provider !== providerName) {
      fail(
        `${source}="${modelId}" belongs to provider "${model.provider}", ` +
          `but purpose "${purpose}" is routed to provider "${providerName}". ` +
          `Either use a ${providerName} model or change ${providerEnvName}.`
      );
    }
    if (model.kind !== kind) {
      const alternatives = registeredModelsFor(providerName, kind);
      if (alternatives.length === 0) {
        fail(
          `${source}="${modelId}" is a ${model.kind} model, but purpose "${purpose}" needs ${kind} — ` +
            `and provider "${providerName}" has NO registered ${kind} model at all. ` +
            `Point this purpose at another provider (LLM_PROVIDER_${purpose.toUpperCase()}=<provider>), ` +
            `or set ${modelEnvName} to an unregistered id with LLM_ALLOW_UNREGISTERED_MODELS=true ` +
            `(its cost_cny will be null). ${PRICE_NOTE}.`
        );
      }
      fail(
        `${source}="${modelId}" is a ${model.kind} model, but purpose "${purpose}" needs ${kind}. ` +
          `Registered ${kind} models for ${providerName}: ${alternatives.join(', ')}.`
      );
    }
  } else if (isDeprecated(modelId)) {
    // 弃用 / 已下线的 id 一律拒绝，即使打开了未登记模型开关 ——
    // 开关是为了放行「还没核价的新模型」，不是为了放行「已经不能用的模型」。
    fail(`${source}: ${unknownModelHint(modelId)}`);
  } else if (!allowUnregistered) {
    fail(
      `${source}="${modelId}" is not in the model registry (backend/llm/models.cjs). ` +
        `${unknownModelHint(modelId)} ` +
        `Register it with a verified price, or set LLM_ALLOW_UNREGISTERED_MODELS=true ` +
        `to accept it with cost_cny=null (unattributable billing). ${PRICE_NOTE}.`
    );
  }

  return { provider: providerName, model: modelId, source };
}

/** 解析某个 provider 的 baseUrl + apiKey。动态 provider 的 apiKeyRequired 由 base_url 是否 loopback 决定。 */
function resolveCredentials(env, providerName, spec) {
  const baseUrlRaw = readString(env, spec.baseUrlEnv) || spec.defaultBaseUrl;
  if (!baseUrlRaw) {
    fail(`${spec.baseUrlEnv} is required to use provider "${providerName}"`);
  }
  const baseUrl = assertSafeBaseUrl(baseUrlRaw, spec.baseUrlEnv);

  const apiKeyRequired =
    spec.apiKeyRequired === null ? !isLoopbackUrl(baseUrlRaw) : spec.apiKeyRequired;

  const apiKey = readString(env, spec.apiKeyEnv);
  if (apiKeyRequired && !apiKey) {
    fail(`${spec.apiKeyEnv} is required to use provider "${providerName}"`);
  }

  return {
    name: providerName,
    baseUrl,
    apiKey,
    apiKeyEnv: spec.apiKeyEnv,
    baseUrlEnv: spec.baseUrlEnv,
    wireApi: spec.wireApi || 'chat',
    headers: spec.headers || Object.freeze({}),
  };
}

/**
 * 解析单个 provider 的凭据，供后台「测试连接 / 列模型」出站调用。
 * 与 loadConfig 共用同一套规则：硬编码 provider 走固定 env；动态 provider 走
 * LLM_API_KEY_<NAME> / LLM_BASE_URL_<NAME> + 注册表回退。
 * ⚠️ 返回含 apiKey 明文，仅供服务端出站，绝不可进任何响应。
 */
function resolveProviderCredentials(env, name, registry = []) {
  let spec = PROVIDERS[name];
  if (!spec) {
    const entry = (Array.isArray(registry) ? registry : []).find(
      e => e && typeof e === 'object' && e.name === name
    );
    if (!entry) fail(`Unknown provider ${JSON.stringify(name)}`);
    spec = buildDynamicSpec(entry);
  }
  return resolveCredentials(env, name, spec);
}

/**
 * 把 llm_model_config 的启用行映射成 loadConfig 的 override 形状：
 *   { routes: { <用途>: { provider, model } } }
 *
 * 规则（宁可不用 override，也不猜）：
 *   - 只看 is_active = true 的行；一行都没有 → 不 override；
 *   - 同一用途有多个不同的 (provider, model) → 歧义，不 override；
 *   - 用途不在已知档位 → 跳过；全部被跳过则不 override；
 *   - 不设置顶层 provider：没被 override 的用途继续走环境变量的默认 provider。
 * 返回 { overrides, reason }，reason 用于如实说明为什么没生效。
 */
function deriveOverrides(rows) {
  const active = (Array.isArray(rows) ? rows : []).filter(row => row && row.is_active === true);
  if (!active.length) return { overrides: null, reason: 'llm_model_config 里没有启用中的配置' };

  const byPurpose = new Map();
  const skipped = [];
  for (const row of active) {
    const purpose = row.purpose;
    if (!PURPOSES.includes(purpose)) { skipped.push(String(purpose)); continue; }
    if (typeof row.provider !== 'string' || !row.provider) { skipped.push(String(purpose)); continue; }
    if (typeof row.model !== 'string' || !row.model) { skipped.push(String(purpose)); continue; }
    const key = `${row.provider}/${row.model}`;
    const entry = byPurpose.get(purpose);
    if (entry && entry.key !== key) {
      return {
        overrides: null,
        reason: `用途 ${purpose} 有多个启用中的配置（${entry.key} / ${key}），无法映射`,
      };
    }
    byPurpose.set(purpose, { key, provider: row.provider, model: row.model });
  }

  if (!byPurpose.size) {
    return {
      overrides: null,
      reason: `启用中的配置没有落在已知用途档位上（${PURPOSES.join(' / ')}）`,
    };
  }

  const routes = {};
  for (const [purpose, entry] of byPurpose) {
    routes[purpose] = { provider: entry.provider, model: entry.model };
  }
  return { overrides: { routes }, reason: null };
}

/**
 * 读取并校验配置。
 *
 * @param {Record<string, string|undefined>} env
 * @param {{provider?: string, routes?: Record<string, string|{provider?:string, model?:string}>}} [overrides]
 *        运行时 override（后台写入 app_config 后由调用方读出传入）。
 *        只允许 provider 与 routes；密钥 / baseUrl / 预算 / 安全开关一律 env-only。
 *        传入的 override 仍会走与 env 完全相同的校验，不合法就抛错。
 */
function loadConfig(env = process.env, overrides = null, registry = []) {
  if (!env || typeof env !== 'object') fail('env must be an object');
  const normalized = normalizeOverrides(overrides);

  // 注册表（中转站）：name -> 条目。动态 provider 的 base_url/proxy 来自这里，
  // api_key 仍只走 env（红线）。硬编码 provider 与注册表 provider 合并成「已知 provider」。
  const registryByName = new Map();
  for (const entry of Array.isArray(registry) ? registry : []) {
    if (entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name) {
      registryByName.set(entry.name, entry);
    }
  }

  function specFor(providerName) {
    if (PROVIDERS[providerName]) return PROVIDERS[providerName];
    const entry = registryByName.get(providerName);
    return entry ? buildDynamicSpec(entry) : null;
  }

  const known = new Set([...KNOWN_PROVIDERS, ...registryByName.keys()]);

  const defaultProvider = normalized.provider || readString(env, 'LLM_PROVIDER') || 'zhipu';
  assertKnownProvider(defaultProvider, normalized.provider ? 'overrides.provider' : 'LLM_PROVIDER', known);

  const allowUnregisteredModels = parseBoolean(
    env.LLM_ALLOW_UNREGISTERED_MODELS,
    'LLM_ALLOW_UNREGISTERED_MODELS'
  );

  const routes = {};
  const routeSources = {};
  const referenced = new Set();

  // 默认 provider 的凭据先校验：缺 key / base url 不安全 是最基础的配置错误，
  // 不该被「某个用途没配模型」这种次生错误掩盖。
  const providers = { [defaultProvider]: resolveCredentials(env, defaultProvider, specFor(defaultProvider)) };
  referenced.add(defaultProvider);

  for (const purpose of PURPOSES) {
    const route = resolveRoute({
      env,
      purpose,
      defaultProvider,
      overrideRoute: normalized.routes[purpose],
      allowUnregistered: allowUnregisteredModels,
      known,
      specFor,
    });
    routes[purpose] = { provider: route.provider, model: route.model };
    routeSources[purpose] = route.source;
    referenced.add(route.provider);
  }

  // 其余被引用的 provider 也要有凭据
  for (const providerName of referenced) {
    if (!providers[providerName]) {
      const spec = specFor(providerName);
      // assertKnownProvider 已拦截未知 provider，这里只是防御 specFor 为空。
      if (!spec) fail(`Unknown provider "${providerName}"`);
      providers[providerName] = resolveCredentials(env, providerName, spec);
    }
  }

  // 跨 provider 故障转移：主 provider 超时/限流/5xx 时按顺序切换备用。
  // 优先读 LLM_FALLBACK_CHAIN（逗号分隔 provider:model），否则回退单条
  // LLM_FALLBACK_PROVIDER + LLM_FALLBACK_MODEL。
  const { fallback, fallbacks } = resolveFallback(env, { known, specFor, providers });

  return {
    provider: defaultProvider,
    providers,
    timeoutMs: parseTimeoutMs(env),
    totalTimeoutMs: parseTotalTimeoutMs(env),
    maxRetries: parseMaxRetries(env),
    budgetCny: parseBudgetCny(env), // null = 不封顶
    budgetMaxUnpricedCalls: parseBudgetMaxUnpricedCalls(env), // null = 不限制
    allowUnregisteredModels,
    routes,
    routeSources,
    fallback,
    fallbacks,
    endpoints: { ...ENDPOINTS },
  };
}

function resolveChainEntry(env, { known, specFor, providers }, raw) {
  const text = String(raw).trim();
  const sep = text.indexOf(':');
  if (sep <= 0 || sep === text.length - 1) {
    fail(
      `LLM_FALLBACK_CHAIN entry ${JSON.stringify(text)} must be "provider:model" ` +
        '(e.g. tokenhub:MiniMax-M2.7)'
    );
  }
  const providerName = text.slice(0, sep).trim();
  const modelId = text.slice(sep + 1).trim();
  if (!known.has(providerName)) {
    fail(`LLM_FALLBACK_CHAIN provider ${JSON.stringify(providerName)} is not known`);
  }
  const credentials = providers[providerName] || (() => {
    const spec = specFor(providerName);
    if (!spec) fail(`Unknown provider "${providerName}"`);
    providers[providerName] = resolveCredentials(env, providerName, spec);
    return providers[providerName];
  })();
  if (!credentials || !credentials.baseUrl) {
    fail(`LLM_FALLBACK_CHAIN provider "${providerName}" has no usable credentials`);
  }
  return {
    provider: providerName,
    model: modelId,
    baseUrl: credentials.baseUrl,
    apiKey: credentials.apiKey,
    wireApi: credentials.wireApi || 'chat',
    headers: credentials.headers || Object.freeze({}),
  };
}

/**
 * 降级链：LLM_FALLBACK_CHAIN="provider:model,provider2:model2,..."
 *   主路由失败（超时/限流/5xx/网络）后按顺序尝试，第一个成功即止。
 * 兼容旧配置：无 chain 时用 LLM_FALLBACK_PROVIDER + LLM_FALLBACK_MODEL（单条）。
 * @returns {{fallback: null|object, fallbacks: Array<object>}}
 */
function resolveFallback(env, ctx) {
  const { known, specFor, providers } = ctx;
  const chainRaw = readString(env, 'LLM_FALLBACK_CHAIN');
  if (chainRaw) {
    const fallbacks = chainRaw
      .split(',')
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => resolveChainEntry(env, ctx, part));
    return { fallback: fallbacks[0] || null, fallbacks };
  }

  const providerName = readString(env, 'LLM_FALLBACK_PROVIDER');
  const modelId = readString(env, 'LLM_FALLBACK_MODEL');
  if (!providerName || !modelId) return { fallback: null, fallbacks: [] };
  if (!known.has(providerName)) return { fallback: null, fallbacks: [] };
  const spec = specFor(providerName);
  if (!spec) return { fallback: null, fallbacks: [] };
  if (!providers[providerName]) {
    try {
      providers[providerName] = resolveCredentials(env, providerName, spec);
    } catch (_) {
      return { fallback: null, fallbacks: [] };
    }
  }
  const credentials = providers[providerName];
  if (!credentials || !credentials.baseUrl) return { fallback: null, fallbacks: [] };
  const single = { provider: providerName, model: modelId, baseUrl: credentials.baseUrl, apiKey: credentials.apiKey };
  return { fallback: single, fallbacks: [single] };
}

/**
 * 脱敏视图，给后台 / 浏览器用。**绝不包含 apiKey 与 baseUrl 的值。**
 * @param {ReturnType<typeof loadConfig>} config
 */
function toPublicView(config) {
  if (!config || typeof config !== 'object') fail('toPublicView requires a config object');
  return {
    defaultProvider: config.provider,
    providers: Object.fromEntries(
      Object.entries(config.providers).map(([name, credentials]) => [
        name,
        {
          hasApiKey: Boolean(credentials.apiKey),
          baseUrlConfigured: Boolean(credentials.baseUrl),
          // 只暴露环境变量**名**，不暴露值 —— 后台要提示「缺哪个 key」就必须知道名字。
          // 硬编码与动态（注册表）provider 的环境变量名都从 credentials 里拿。
          apiKeyEnv: credentials.apiKeyEnv,
          baseUrlEnv: credentials.baseUrlEnv,
        },
      ])
    ),
    purposes: Object.fromEntries(
      PURPOSES.map(purpose => {
        const route = config.routes[purpose];
        return [
          purpose,
          {
            provider: route.provider,
            model: route.model,
            // 'builtin' | 'override' | 'LLM_MODEL_<PURPOSE>' | 'LLM_MODEL_DEFAULT'
            source: config.routeSources[purpose],
            // false 表示该模型未在 models.cjs 登记价格，cost_cny 会是 null
            priced: isRegistered(route.model),
          },
        ];
      })
    ),
    timeoutMs: config.timeoutMs,
    totalTimeoutMs: config.totalTimeoutMs,
    maxRetries: config.maxRetries,
    budgetCny: config.budgetCny,
    budgetCapped: config.budgetCny !== null,
    budgetMaxUnpricedCalls: config.budgetMaxUnpricedCalls ?? null,
    budgetMaxUnpricedCallsCapped: (config.budgetMaxUnpricedCalls ?? null) !== null,
    allowUnregisteredModels: config.allowUnregisteredModels,
  };
}

module.exports = {
  loadConfig,
  toPublicView,
  resolveProviderCredentials,
  deriveOverrides,
  ALLOWED_OVERRIDE_KEYS,
  ALLOWED_ROUTE_KEYS,
  PROVIDERS,
  ENDPOINTS,
  DEFAULT_ZHIPU_BASE_URL,
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_QWEN_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  DEFAULT_MAX_RETRIES,
  LOOPBACK_HOSTS,
};
