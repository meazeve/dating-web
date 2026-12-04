'use strict';

/**
 * 把内部错误转成**可以安全返回给浏览器 / 前端**的形状。
 *
 * ## 为什么是白名单，而不是抹除式
 *
 * 抹除式（"把已知危险模式替换成占位符"）漏一个模式就泄露 —— 内部路径、URL、栈、
 * cause 链、第三方库自带的文件名……不可能穷举。所以这里反过来做：
 *
 *   **对外 message 完全由本文件自己生成**，只从原始错误里提取**白名单内的 token**，
 *   其余内容（无论多像无害的散文）一律丢弃，不做任何"原样透出"。
 *
 * 结果是：漏配一个模式的后果是"信息变少"（运维去看服务端日志里的原始 message），
 * 而不是"信息泄露"。这是失败时保守的方向。
 *
 * ## 白名单内容（对操作者有行动价值，且本身不是敏感信息）
 *
 *   - 本层读取的环境变量**名**（不含值）—— 运维才知道该改哪个
 *   - 已登记的 model id / provider 名 / 用途名 / endpoint / errorKind
 *   - 形状受限的 model id（见 `SAFE_MODEL_ID`：无点、无斜杠、无冒号），
 *     让"未登记模型"错误能说出用户填了什么
 *   - 纯整数（HTTP 状态码、次数、毫秒数）
 *
 * ## 明确不通过的
 *
 *   绝对/相对路径、文件名（含 `.cjs`）、URL（含主机名与端口）、栈、cause 链、
 *   apiKey 值、任何带 `/ \ : .` 的 token、任何散文。
 *
 * 纯函数、无副作用、不读 env、不发网络。
 */

const {
  ERROR_KINDS,
  ENDPOINT_VALUES,
  PURPOSES,
  KNOWN_PROVIDERS,
  MODELS,
  DEPRECATED_MODEL_IDS,
  routeEnvName,
} = require('./models.cjs');
const { isRetryable } = require('./client.cjs');

/** 内部错误前缀（config.cjs 的 fail() 会加）。 */
const CONFIG_PREFIX = '[llm/config] ';

/** 本层读取的全部固定环境变量名。 */
const STATIC_ENV_NAMES = Object.freeze([
  'LLM_PROVIDER',
  'LLM_MODEL_DEFAULT',
  'LLM_TIMEOUT_MS',
  'LLM_TOTAL_TIMEOUT_MS',
  'LLM_MAX_RETRIES',
  'LLM_BUDGET_CNY',
  'LLM_BUDGET_MAX_UNPRICED_CALLS',
  'LLM_ALLOW_UNREGISTERED_MODELS',
  'ZHIPU_API_KEY',
  'ZHIPU_BASE_URL',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'DASHSCOPE_API_KEY',
  'DASHSCOPE_BASE_URL',
  'LOCAL_LLM_API_KEY',
  'LOCAL_LLM_BASE_URL',
]);

/** 每个用途两个动态环境变量名：LLM_MODEL_<用途> / LLM_PROVIDER_<用途>。 */
const DYNAMIC_ENV_NAMES = Object.freeze(
  PURPOSES.flatMap(purpose => [
    routeEnvName(purpose),
    `LLM_PROVIDER_${purpose.toUpperCase()}`,
  ])
);

const ENV_NAMES = new Set([...STATIC_ENV_NAMES, ...DYNAMIC_ENV_NAMES]);

/** 已登记的模型 id + 已废弃的 id（提示里会出现）。 */
const KNOWN_MODEL_IDS = new Set([
  ...Object.keys(MODELS),
  ...Object.keys(DEPRECATED_MODEL_IDS),
]);

/** 允许原样出现的受控词表。 */
const SAFE_WORDS = new Set([
  ...ERROR_KINDS,
  ...ENDPOINT_VALUES,
  ...PURPOSES,
  ...KNOWN_PROVIDERS,
]);

/**
 * 形状受限的 model id：只含字母数字与 `-` `_`，长度 ≤ 64，
 * **不含点、斜杠、冒号**，且**必须含数字或连字符/下划线**。
 *
 * 为什么排除点：主机名（`internal-llm.corp.example.com`）和文件名（`models.cjs`）
 * 都靠点区分。排除点就同时挡掉了"内部地址"与"内部文件名"两类泄露。
 *
 * 为什么必须含数字或连字符：否则 `failed` / `with` / `request` 这类散文单词会
 * 全部通过，白名单就退化回"原样透出"。已登记的 8 个 model id 全部含数字或连字符
 * （`glm-4-flash-250414` / `embedding-3` / `deepseek-flash` / `gpt-4o`）。
 *
 * 残留风险（诚实记录）：形如 `internal-llm` 的**裸** token（无点、无斜杠）会通过。
 * 它不是路径、不是 URL、不是凭据，但确实是内部命名。这类信息本身不含凭据，
 * 且需要出现在原始 message 里才会被提取 —— 完整主机名/路径形态一律被拒。
 */
const SAFE_MODEL_ID = /^(?=.*[0-9_-])[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** 纯整数：HTTP 状态码、重试次数、毫秒数。带小数点/负号/前导零的一律不要。 */
const SAFE_INTEGER = /^(?:0|[1-9][0-9]{0,8})$/;

/** 最多回显多少个 token，避免把整张模型表塞进前端响应。 */
const MAX_TOKENS = 12;

/** 每个 kind 的固定文案。**对外 message 的主体永远来自这里**，不来自原始错误。 */
const KIND_TEMPLATES = Object.freeze({
  config: 'LLM 配置校验失败',
  unknown_model: '请求的模型未在模型登记表中登记',
  budget_exceeded: 'LLM 预算熔断已触发',
  timeout: 'LLM 调用超时',
  rate_limited: '上游限流（HTTP 429）',
  server_error: '上游服务错误（HTTP 5xx）',
  network: '网络错误，无法连接上游',
  client_error: '上游拒绝了请求（HTTP 4xx）',
  invalid_response: '上游响应格式不可用',
  internal: 'LLM 层内部错误',
});

/** token 首尾的标点，剥掉后再判定（`400:` → `400`）。只剥首尾，不动内部。 */
const EDGE_PUNCTUATION = /^[.,;:!?]+|[.,;:!?]+$/g;

/**
 * 从原始 message 里提取白名单 token。
 * 提取不到就返回空数组 —— 调用方退回纯模板。
 *
 * 安全要点：
 *  - **不在 `=` 上切分**。`ZHIPU_API_KEY=sk-live-xxx` 若按 `=` 切开，右半段
 *    `sk-live-xxx` 会通过 model id 形状规则 → 泄露凭据。所以含 `=` 的 token
 *    只在**左半段是已知环境变量名**时收下左半段，右半段整段丢弃。
 *  - 只剥首尾标点，内部的 `:` `/` `.` 一律保留 → `host:8080`、`a/b`、`x.cjs`
 *    整体被拒，不会被切碎后蒙混过关。
 *
 * @param {string} raw
 * @returns {string[]} 按优先级排序（环境变量名 > 受控词表 > model id > 整数）
 */
function extractSafeTokens(raw) {
  /** @type {Map<string, number>} token -> 优先级（数字越小越优先） */
  const found = new Map();

  // 只按空白与引号/括号类分隔符切；一个 URL / 路径会整体成为一个 token，
  // 然后因为含 `/` `:` `.` 而整块被拒。
  for (const piece of raw.split(/[\s,;'"`()[\]{}<>|]+/)) {
    if (piece === '') continue;

    let candidate = piece;
    if (candidate.includes('=')) {
      const left = candidate.slice(0, candidate.indexOf('='));
      if (!ENV_NAMES.has(left)) continue; // 右半段可能是凭据，整段丢弃
      candidate = left;
    }

    candidate = candidate.replace(EDGE_PUNCTUATION, '');
    if (candidate === '') continue;

    let priority;
    if (ENV_NAMES.has(candidate)) priority = 0;
    else if (SAFE_WORDS.has(candidate)) priority = 1;
    else if (KNOWN_MODEL_IDS.has(candidate)) priority = 2;
    else if (SAFE_INTEGER.test(candidate)) priority = 4;
    else if (SAFE_MODEL_ID.test(candidate)) priority = 3;
    else continue;

    if (!found.has(candidate)) found.set(candidate, priority);
  }

  return [...found.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, MAX_TOKENS)
    .map(([token]) => token);
}

/**
 * @param {unknown} error
 * @returns {{kind: string, message: string, retryable: boolean}}
 */
function toPublicError(error) {
  const raw =
    error && typeof error.message === 'string' && error.message.length > 0
      ? error.message
      : '';

  let kind = 'internal';
  if (error && typeof error.kind === 'string' && ERROR_KINDS.includes(error.kind)) {
    kind = error.kind;
  } else if (raw.startsWith(CONFIG_PREFIX)) {
    kind = 'config';
  }

  const template = KIND_TEMPLATES[kind];
  const tokens = extractSafeTokens(raw);

  return {
    kind,
    message: tokens.length > 0 ? `${template}（${tokens.join('、')}）` : template,
    // 供前端决定是否提示「稍后重试」；config / unknown_model / budget_exceeded 不可重试
    retryable: isRetryable(kind),
  };
}

module.exports = { toPublicError, KIND_TEMPLATES };
