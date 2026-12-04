/**
 * =============================================================================
 *  models.config.mjs —— 模型服务配置层「单一事实来源」（Single Source of Truth）
 * =============================================================================
 *
 *  设计原则
 *  1. 本文件是唯一的模型配置文件。想改模型/温度/超时/维度，只改这里（或环境变量），
 *     不要在业务代码里散落硬编码。
 *  2. 所有字段都可被环境变量覆盖；环境变量名一律加前缀 `ZHIPU_` 或 `MODEL_`，
 *     避免和系统里已有的通用变量（如 TIMEOUT_MS）撞名。
 *  3. 本文件【只读环境变量，不读写文件、不打印任何东西】——CLI、doctor、测试都可安全 import。
 *     读取过程对 ZHIPU_API_KEY 做了存在性拦截，只比较长度，不取任何字符。
 *
 *  ─────────────────────────────────────────────────────────────────────────────
 *  环境变量 → 字段 映射表（覆盖优先级：环境变量 > 本文件默认值）
 *  ─────────────────────────────────────────────────────────────────────────────
 *  | 环境变量                          | 覆盖字段                                  | 默认值                                       |
 *  |-----------------------------------|-------------------------------------------|----------------------------------------------|
 *  | MODEL_PROVIDER                    | provider                                  | zhipu                                        |
 *  | ZHIPU_BASE_URL                    | baseUrl                                   | https://open.bigmodel.cn/api/paas/v4         |
 *  | ZHIPU_API_KEY                     | guardrails…（不进入本配置，见 lib/env.mjs）| （无，必填）                                 |
 *  | ZHIPU_CHAT_MODEL_FAST             | chat.tier.fast                            | glm-5.3-flash                                |
 *  | ZHIPU_CHAT_MODEL_BALANCED         | chat.tier.balanced                        | glm-5.4                                      |
 *  | ZHIPU_CHAT_MODEL_STRONG           | chat.tier.strong                          | glm-5.4                                      |
 *  | ZHIPU_CHAT_MODEL                  | chat.tier.{fast,balanced,strong} 同时覆盖  | （空；设了就以它为唯一对话模型）             |
 *  | ZHIPU_PURPOSE_<用途大写>_TIER     | purposes.<用途>.tier                      | 见下方 purposes 默认档位                     |
 *  | ZHIPU_PURPOSE_<用途大写>_TEMPERATURE | purposes.<用途>.temperature            | 见下方 purposes                              |
 *  | ZHIPU_PURPOSE_<用途大写>_MAX_TOKENS   | purposes.<用途>.maxTokens              | 见下方 purposes                              |
 *  | ZHIPU_PURPOSE_<用途大写>_TIMEOUT_MS   | purposes.<用途>.timeoutMs              | 见下方 purposes                              |
 *  | ZHIPU_EMBEDDING_MODEL             | embedding.model                           | embedding-3                                  |
 *  | ZHIPU_EMBEDDING_DIMENSIONS        | embedding.dimensions                      | 1024（允许 256–2048）                        |
 *  | ZHIPU_EMBEDDING_NORMALIZE         | embedding.normalize                       | true                                         |
 *  | ZHIPU_EMBEDDING_TIMEOUT_MS        | embedding.timeoutMs                       | 15000                                        |
 *  | ZHIPU_MAX_ATTEMPTS                | retry.max_attempts                        | 3                                            |
 *  | ZHIPU_RETRY_BASE_DELAY_MS         | retry.base_delay_ms                       | 500                                          |
 *  | ZHIPU_RETRY_BACKOFF               | retry.backoff                             | 2                                            |
 *  | MODEL_BUDGET_ENFORCED             | guardrails.budget_enforced                | false（本阶段「预算暂时不封顶」）             |
 *  | MODEL_BUDGET_PER_PAIR_TOKENS      | guardrails.budget_per_pair_tokens         | null                                         |
 *  | MODEL_BUDGET_PER_USER_DAILY_CNY   | guardrails.budget_per_user_daily_cny      | null                                         |
 *  | MODEL_LOG_RECORD_USAGE            | guardrails.logging.record_usage           | true                                         |
 *  | MODEL_LOG_PII_MODE                | guardrails.logging.pii_mode               | hash（可选 raw / hash / off）                |
 *  | LOCAL_MODEL_BASE_URL              | localModel.baseUrl                        | http://127.0.0.1:11434/v1                    |
 *  | LOCAL_MODEL_NAME                  | localModel.model                          | （空）                                       |
 *  | LOCAL_MODEL_ENABLED               | localModel.enabled                        | false                                        |
 *  | LOCAL_MODEL_TIMEOUT_MS            | localModel.timeoutMs                      | 15000                                        |
 *
 *  <用途大写> 规则：purpose 名转大写并把 `-`/空格 换成 `_`。
 *  例：onboarding_extract → ZHIPU_PURPOSE_ONBOARDING_EXTRACT_TEMPERATURE
 *      dialogue_agent     → ZHIPU_PURPOSE_DIALOGUE_AGENT_TIER
 *      red_letter_summary → ZHIPU_PURPOSE_RED_LETTER_SUMMARY_MAX_TOKENS
 *
 *  布尔解析：1/true/yes/on/y → true；0/false/no/off/n → false；其他 → 回退默认值。
 *  数值解析：非有限数或越界 → 回退默认值（不会因为一个错别字把超时变成 NaN）。
 *  null 语义：环境变量写 `null` / `none` / `off`（不区分大小写）→ 解析为 null（用于预算项）。
 *
 *  ─────────────────────────────────────────────────────────────────────────────
 *  两个容易踩的坑（已写进 README-model.md）
 *  ─────────────────────────────────────────────────────────────────────────────
 *  · MODEL_PROVIDER 有两个消费者：
 *      - 本文件用 `MODEL_PROVIDER=local` 决定 provider 字段；
 *      - 客户端工厂（见下方 createConfiguredClient）用 ENABLE_LOCAL_MODEL=true
 *        或 LOCAL_MODEL_ENABLED=true 来决定实际请求打向智谱还是本地模型。
 *    两者是「声明」与「执行」的关系，切换时按 README 三步同时设置。
 *  · embedding.dimensions 一旦有存量向量，改动必须重建全部向量，见文件末尾说明。
 *
 * =============================================================================
 */

// ── 智谱官方固定值（已核实，不要改）───────────────────────────────────────────
export const ZHIPU_DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
export const LOCAL_DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';

/** 对话档位：fast 普惠快 / balanced 均衡 / strong 最强 */
export const CHAT_TIERS = Object.freeze(['fast', 'balanced', 'strong']);

/** embedding-3 允许的维度区间（官方：256–2048，可自定义） */
export const EMBEDDING_MIN_DIMENSIONS = 256;
export const EMBEDDING_MAX_DIMENSIONS = 2048;

/** 可选供应商。正式公司会切到本地模型：保持 OpenAI 兼容协议即可零改代码 */
export const PROVIDERS = Object.freeze(['zhipu', 'local', 'mock']);
export const PII_MODES = Object.freeze(['raw', 'hash', 'off']);

// ── 环境变量读取小工具（只读，不打印）────────────────────────────────────────

/** 读取环境变量，未设置或空白返回 undefined */
function readRaw(name) {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = String(value).trim();
  return trimmed === '' ? undefined : trimmed;
}

/** 解析布尔；非法值回退 fallback */
function readBool(name, fallback) {
  const raw = readRaw(name);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on', 'y'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off', 'n'].includes(normalized)) return false;
  return fallback;
}

/** 解析数值；非法值或越界回退 fallback */
function readNumber(name, fallback, { min, max, integer = false } = {}) {
  const raw = readRaw(name);
  if (raw === undefined) return fallback;
  const value = integer ? Number.parseInt(raw, 10) : Number(raw);
  if (!Number.isFinite(value)) return fallback;
  if (integer && !Number.isInteger(value)) return fallback;
  if (min !== undefined && value < min) return fallback;
  if (max !== undefined && value > max) return fallback;
  return value;
}

/** 解析「可为 null 的数值」：写 null/none/off 表示显式关闭 */
function readNullableNumber(name, fallback, options) {
  const raw = readRaw(name);
  if (raw === undefined) return fallback;
  if (['null', 'none', 'off'].includes(raw.toLowerCase())) return null;
  return readNumber(name, fallback, options);
}

/** 解析枚举；非法值回退 fallback */
function readEnum(name, fallback, allowed) {
  const raw = readRaw(name);
  if (raw === undefined) return fallback;
  const normalized = raw.toLowerCase();
  return allowed.includes(normalized) ? normalized : fallback;
}

/** 解析 CSV 列表（模型快照 / 兜底顺序） */
function readCsv(name, fallback) {
  const raw = readRaw(name);
  if (raw === undefined) return fallback;
  const items = raw.split(',').map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? items : fallback;
}

/** 用途名 → 环境变量中缀：onboarding_extract → ONBOARDING_EXTRACT */
function purposeEnvKey(purpose) {
  return String(purpose).trim().toUpperCase().replace(/[-\s]+/g, '_');
}

// ── 用途默认值 ───────────────────────────────────────────────────────────────

/**
 * 各用途默认配置。字段含义：
 *  - tier        使用的对话档位（fast / balanced / strong），决定默认模型 ID
 *  - model       显式钉死模型 ID（可选；设了就不走档位映射）
 *  - temperature 采样温度
 *  - maxTokens   单次生成上限（OpenAI 兼容字段名为 max_tokens）
 *  - timeoutMs   单次 HTTP 请求超时（不含重试等待）
 *  - responseFormat  'json' 表示要求结构化 JSON 输出
 *  - note        用途说明
 *
 * 超时取舍：对话编排（dialogue_agent）走「配对 loading 页」等前台交互，
 * 单轮超时钉 8000ms；抽取类（onboarding_extract）是用户主动提交后等结果，
 * 可放宽到 30000ms；审核与摘要走后台，给 20000ms。
 */
const PURPOSE_DEFAULTS = {
  // 对话式资料抽取：两段长文本 → 结构化 JSON，非流式，允许最慢
  onboarding_extract: {
    tier: 'balanced',
    temperature: 0.2,
    maxTokens: 2500,
    timeoutMs: 30000,
    responseFormat: 'json',
    note: '对话式资料抽取：用户自然语言 → 画像 JSON（L1）',
  },
  // 双分身对话：前台 loading 页等结果，单轮必须快；温度略高让分身有人味
  dialogue_agent: {
    tier: 'fast',
    temperature: 0.8,
    maxTokens: 400,
    timeoutMs: 8000,
    responseFormat: 'json',
    note: '双分身对话：A↔B 分身各 3~5 轮（L3），单轮超时 8000ms',
  },
  // 文本审核辅助：只做「辅助」，命中即上报人工，温度必须低
  moderation_text: {
    tier: 'balanced',
    temperature: 0.0,
    maxTokens: 600,
    timeoutMs: 20000,
    responseFormat: 'json',
    note: '文本审核辅助：粗筛风险标签，不做最终裁决',
  },
  // 红娘信（每周匹配结果摘要）：后端批处理生成，质量优先
  red_letter_summary: {
    tier: 'balanced',
    temperature: 0.7,
    maxTokens: 900,
    timeoutMs: 20000,
    responseFormat: 'text',
    note: '红娘信：每周三封匹配结果的个性化摘要',
  },
  // 兼容别名：部分调用方会写成 onbording/slot extract，这里给出统一入口
  profile_chat: {
    tier: 'balanced',
    temperature: 0.5,
    maxTokens: 600,
    timeoutMs: 8000,
    responseFormat: 'text',
    note: '资料页对话补全：引导式追问（非结构化）',
  },
};

// ── 配置对象（工厂函数，每次调用重新读取环境变量）──────────────────────────

function buildPurposes() {
  const purposes = {};
  for (const [purpose, defaults] of Object.entries(PURPOSE_DEFAULTS)) {
    const key = purposeEnvKey(purpose);
    purposes[purpose] = {
      tier: readEnum(`ZHIPU_PURPOSE_${key}_TIER`, defaults.tier, CHAT_TIERS),
      // 显式钉死模型（最高优先级，覆盖 tier 映射）
      model: readRaw(`ZHIPU_PURPOSE_${key}_MODEL`) ?? null,
      temperature: readNumber(`ZHIPU_PURPOSE_${key}_TEMPERATURE`, defaults.temperature, {
        min: 0,
        max: 2,
      }),
      maxTokens: readNumber(`ZHIPU_PURPOSE_${key}_MAX_TOKENS`, defaults.maxTokens, {
        min: 1,
        integer: true,
      }),
      timeoutMs: readNumber(`ZHIPU_PURPOSE_${key}_TIMEOUT_MS`, defaults.timeoutMs, {
        min: 100,
        integer: true,
      }),
      responseFormat: defaults.responseFormat,
      note: defaults.note,
    };
  }
  return purposes;
}

/**
 * 构建完整配置对象。
 * @returns {typeof modelsConfig} 与模块导出的 modelsConfig 同构
 */
function buildConfig() {
  const provider = readEnum('MODEL_PROVIDER', 'zhipu', PROVIDERS);

  // 单一「全局对话模型」覆盖：一次把三档都指向同一个模型
  const globalChatModel = readRaw('ZHIPU_CHAT_MODEL');

  const chat = {
    tier: {
      fast: globalChatModel ?? readRaw('ZHIPU_CHAT_MODEL_FAST') ?? 'glm-5.3-flash',
      balanced: globalChatModel ?? readRaw('ZHIPU_CHAT_MODEL_BALANCED') ?? 'glm-5.4',
      strong: globalChatModel ?? readRaw('ZHIPU_CHAT_MODEL_STRONG') ?? 'glm-5.4',
    },
    // 使用快照：模型下线时从这里挑替代（只做声明，不自动路由）
    snapshot: readCsv('ZHIPU_CHAT_SNAPSHOT', ['glm-5.4', 'glm-5.3-flash']),
  };

  const embedding = {
    model: readRaw('ZHIPU_EMBEDDING_MODEL') ?? 'embedding-3',
    /**
     * 维度默认 1024，理由与风险：
     *  - embedding-3 支持 256–2048 自定义；1024 是「检索质量 / 存储与计算成本」的平衡点，
     *    也便于直接把 pgvector 表建成 vector(1024)，后续无需索引重建参数调整。
     *  - ⚠️ 一旦有存量向量（已入库的历史 users 向量），改 dimensions 必须
     *    【重建全部向量】并同步 ALTER 向量表列宽；否则新旧向量维度不一致，
     *    相似度计算直接报错或静默错配。详见 README-model.md「embedding 维度变更风险」。
     */
    dimensions: readNumber('ZHIPU_EMBEDDING_DIMENSIONS', 1024, {
      min: EMBEDDING_MIN_DIMENSIONS,
      max: EMBEDDING_MAX_DIMENSIONS,
      integer: true,
    }),
    // 归一化到单位长度：用余弦相似度/内积时结果稳定，跨批次可比
    normalize: readBool('ZHIPU_EMBEDDING_NORMALIZE', true),
    timeoutMs: readNumber('ZHIPU_EMBEDDING_TIMEOUT_MS', 15000, { min: 100, integer: true }),
    // 单次输入 token 上限（官方：8K）。仅声明 + 客户端侧粗检，不做精确分词
    maxInputTokens: 8192,
  };

  const retry = {
    max_attempts: readNumber('ZHIPU_MAX_ATTEMPTS', 3, { min: 1, max: 10, integer: true }),
    base_delay_ms: readNumber('ZHIPU_RETRY_BASE_DELAY_MS', 500, { min: 0, integer: true }),
    backoff: readNumber('ZHIPU_RETRY_BACKOFF', 2, { min: 1, max: 10 }),
    // 仅在 429 / 5xx / 网络错误 / 超时 时重试；4xx（除 429）不重试
    retryOn: [429, 500, 502, 503, 504],
    retryOnNetworkError: true,
    // 单次退避等待上限，避免 Retry-After 过大把请求挂死
    max_delay_ms: 30000,
  };

  const guardrails = {
    // 用户明确要求「预算暂时不封顶」，因此这里只计量、不拦截。改 true 前请先接好拦截逻辑
    budget_enforced: readBool('MODEL_BUDGET_ENFORCED', false),
    budget_per_pair_tokens: readNullableNumber('MODEL_BUDGET_PER_PAIR_TOKENS', null, {
      min: 0,
      integer: true,
    }),
    budget_per_user_daily_cny: readNullableNumber('MODEL_BUDGET_PER_USER_DAILY_CNY', null, {
      min: 0,
    }),
    logging: {
      record_usage: readBool('MODEL_LOG_RECORD_USAGE', true),
      // raw | hash | off —— 默认 hash：只落 PII 的哈希摘要，不落原文
      pii_mode: readEnum('MODEL_LOG_PII_MODE', 'hash', PII_MODES),
    },
  };

  const localModel = {
    /**
     * 预留给「正式公司切本地模型」：只要对端实现 OpenAI 兼容协议
     * （POST {baseUrl}/chat/completions、/embeddings，Authorization: Bearer），
     * 就无需改业务代码，只换 baseUrl / model。
     * 默认 Ollama 的 OpenAI 兼容端口：http://127.0.0.1:11434/v1
     */
    baseUrl: readRaw('LOCAL_MODEL_BASE_URL') ?? LOCAL_DEFAULT_BASE_URL,
    model: readRaw('LOCAL_MODEL_NAME') ?? '',
    enabled: readBool('LOCAL_MODEL_ENABLED', false),
    // 本地模型 API Key 通常为空；Ollama 不校验。留空即不带 Authorization 头
    apiKeyEnv: 'LOCAL_MODEL_API_KEY',
    timeoutMs: readNumber('LOCAL_MODEL_TIMEOUT_MS', 15000, { min: 100, integer: true }),
  };

  return {
    // 全局
    provider,
    baseUrl: readRaw('ZHIPU_BASE_URL') ?? ZHIPU_DEFAULT_BASE_URL,
    chat,
    purposes: buildPurposes(),
    embedding,
    retry,
    guardrails,
    localModel,
    // 便利字段：默认 embedding，走独立端点 /embeddings
    embeddingPurpose: 'profile_embedding',
  };
}

/** 单一事实来源：所有模块只从这里取模型配置 */
export const modelsConfig = buildConfig();

/**
 * 必需用途清单（供 doctor 自检 / 契约测试使用）。
 * 新增用途时必须同时更新本清单，防止漏配置。
 */
export const REQUIRED_PURPOSES = Object.freeze([
  'onboarding_extract',
  'dialogue_agent',
  'moderation_text',
  'red_letter_summary',
]);

// ── 对外函数 ─────────────────────────────────────────────────────────────────

/**
 * 解析某个用途最终使用的模型与生成参数。
 * @param {string} purpose 用途名，如 'dialogue_agent'
 * @returns {{purpose: string, model: string, temperature: number, maxTokens: number, timeoutMs: number, tier: string | null, rawTier: string | null, responseFormat: string, note: string, usingDefault: boolean}}
 * @throws {Error} 未知用途时抛错（属编程错误，不用静默兜底，避免把钱花在错的用途上）
 */
export function resolveModel(purpose) {
  if (typeof purpose !== 'string' || purpose.trim() === '') {
    throw new Error('resolveModel: purpose 必须是非空字符串');
  }
  const key = purpose.trim();
  const config = modelsConfig.purposes[key];

  // 未注册的用途：给出明确报错，而不是悄悄用默认档
  if (!config) {
    const known = Object.keys(modelsConfig.purposes).join(', ');
    throw new Error(`resolveModel: 未知用途 "${key}"（已注册用途：${known}）`);
  }

  // 优先级：用途级显式 model > 档位映射
  const model = config.model ?? modelsConfig.chat.tier[config.tier];
  if (typeof model !== 'string' || model === '') {
    throw new Error(`resolveModel: 用途 "${key}" 解析不到模型 ID（检查 ZHIPU_CHAT_MODEL* 环境变量）`);
  }

  const isEmbeddingPurpose = key === modelsConfig.embeddingPurpose;
  return {
    purpose: key,
    model: isEmbeddingPurpose ? modelsConfig.embedding.model : model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    timeoutMs: config.timeoutMs,
    tier: isEmbeddingPurpose ? null : config.tier,
    rawTier: config.tier,
    responseFormat: config.responseFormat,
    note: config.note,
    usingDefault: config.model === null,
  };
}

/**
 * 取 embedding 配置（附带维度合法性校验，防止环境变量写坏跑到运行期才发现）。
 * @returns {{model: string, dimensions: number, normalize: boolean, timeoutMs: number}}
 */
export function resolveEmbedding() {
  const { model, dimensions, normalize, timeoutMs } = modelsConfig.embedding;
  if (!Number.isInteger(dimensions) || dimensions < EMBEDDING_MIN_DIMENSIONS || dimensions > EMBEDDING_MAX_DIMENSIONS) {
    throw new Error(
      `resolveEmbedding: dimensions=${dimensions} 非法，embedding-3 仅支持 ${EMBEDDING_MIN_DIMENSIONS}–${EMBEDDING_MAX_DIMENSIONS} 的整数`,
    );
  }
  return { model, dimensions, normalize, timeoutMs };
}

/**
 * 判断某个用途是否走 embedding 端点（/embeddings）而不是对话端点（/chat/completions）。
 * @param {string} purpose
 * @returns {boolean}
 */
export function isEmbeddingPurpose(purpose) {
  return purpose === modelsConfig.embeddingPurpose || purpose === 'embedding';
}

/**
 * 按当前配置创建「可直接用」的客户端（智谱 / 本地模型）。
 * 这里用动态 import 避免 config → lib 的循环依赖。
 * @param {{fetchImpl?: typeof fetch, apiKeyEnv?: string}} [options]
 * @returns {Promise<{client: object, provider: string, baseUrl: string, model: string}>}
 */
export async function createConfiguredClient(options = {}) {
  const { createZhipuClient } = await import('../lib/zhipu.mjs');
  const useLocal = modelsConfig.provider === 'local' || modelsConfig.localModel.enabled;
  if (!useLocal) {
    const { readEnv } = await import('../lib/env.mjs');
    const env = readEnv();
    if (!env.ok) {
      throw new Error(`未配置 ZHIPU_API_KEY：环境变量 ${env.missing.join(', ')} 未设置`);
    }
    const client = createZhipuClient({
      apiKey: env.apiKey,
      baseUrl: modelsConfig.baseUrl,
      fetchImpl: options.fetchImpl,
    });
    return { client, provider: 'zhipu', baseUrl: modelsConfig.baseUrl, model: modelsConfig.chat.tier.balanced };
  }
  if (!modelsConfig.localModel.model) {
    throw new Error('本地模型未配置：请设置 LOCAL_MODEL_NAME（以及 LOCAL_MODEL_ENABLED=true）');
  }
  const client = createZhipuClient({
    apiKey: process.env[modelsConfig.localModel.apiKeyEnv] ?? '',
    baseUrl: modelsConfig.localModel.baseUrl,
    fetchImpl: options.fetchImpl,
  });
  return {
    client,
    provider: 'local',
    baseUrl: modelsConfig.localModel.baseUrl,
    model: modelsConfig.localModel.model,
  };
}

export default modelsConfig;
