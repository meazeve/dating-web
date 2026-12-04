'use strict';

// llm 层适配层。已按 backend/llm/ 的**实际导出**适配（2026-12-04）：
//
//   config.cjs  -> { loadConfig(env, overrides), toPublicView(config), ... }
//   usage.cjs   -> { createUsageTracker, toLedgerFields, LEDGER_STATUSES }
//   client.cjs  -> 统一调用入口
//
// 安全约束：只把 `toPublicView()` 的结果交给浏览器。该函数由 llm 层保证
// **不含 apiKey 与 baseUrl 的值**（只有 hasApiKey / baseUrlConfigured 两个布尔，
// 外加 apiKeyEnv / baseUrlEnv 两个**环境变量名**）。
// 本模块再加一层白名单过滤，防止将来 toPublicView 变宽时把凭据带出去。

const PURPOSES = ['extract', 'dialogue', 'reason_card', 'embedding'];

// 允许透给浏览器的字段白名单。任何不在表里的键一律丢弃。
// 与 backend/llm/config.cjs#toPublicView 的当前形状一致（2026-12-04）。
const PUBLIC_FIELDS = [
  'defaultProvider', 'providers', 'purposes',
  'timeoutMs', 'totalTimeoutMs', 'maxRetries',
  'budgetCny', 'budgetCapped',
  // 第二道预算熔断（未计价调用数上限）。llm 层 2026-12-04 新增，纯新增字段。
  'budgetMaxUnpricedCalls', 'budgetMaxUnpricedCallsCapped',
  'allowUnregisteredModels',
];

// providers[name] 只允许这几个字段，绝不透出 apiKey / baseUrl 的**值**。
// apiKeyEnv / baseUrlEnv 是**环境变量名**（如 'ZHIPU_API_KEY'），不是值 —— 运维在后台
// 看到某 provider 缺 key 时，靠它才知道该配哪个变量，所以必须透出。
// 注意：这是 llm 层 toPublicView 的形状变更（2026-12-04 追加），白名单漏了会导致页面
// 拿不到变量名；llm-bridge 的 missing_fields 漂移检测能报出这类漏配。
const PROVIDER_FIELDS = ['hasApiKey', 'baseUrlConfigured', 'apiKeyEnv', 'baseUrlEnv'];

// 环境变量名的形状约束。即使将来 llm 层误把值塞进 apiKeyEnv/baseUrlEnv，
// 形状不符就丢掉（宁可页面少显示一个变量名，也不透出疑似凭据的东西）。
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

// 本地兜底脱敏：只在 llm 层没有提供 toPublicError 时使用。
// 与 toPublicError 的差别：它**不覆盖相对路径的非 .cjs 模块名**（如 `./rel/y.js`），
// 所以 server.cjs 在 toPublicError 之后还会再跑一遍这层正则做纵深防御。
function legacySanitize(message) {
  if (typeof message !== 'string') return '配置不合法';
  return message
    // 形如 backend/llm/models.cjs、/abs/path/x.cjs、./rel/y.js 的路径
    .replace(/[\w.-]*[\\/][\w.\\/-]*\.(?:cjs|js|mjs|json|sql|ts|py)\b/g, '<内部文件>')
    .replace(/(?:^|[\s"'(])(?:\/[\w.-]+){2,}\/?/g, ' <内部路径>')
    .replace(/`[^`]*[\\/][^`]*`/g, '<内部文件>')
    .slice(0, 600);
}

function safeRequire(relative) {
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return require(relative);
  } catch {
    return null;
  }
}

// llm 层提供的错误脱敏入口（backend/llm/public-error.cjs#toPublicError）。
// 缺失时退回本地正则层，绝不把原始 error.message 直接交给浏览器。
//
// ⚠️ 语义（llm 层 2026-12-04 改为**白名单式**）：`message` 不再是"原始错误文本抹掉危险部分"，
// 而是 llm 层按 kind 生成的固定模板 + 白名单 token（环境变量名、model id、provider、
// 用途、endpoint、纯整数）。绝对路径、文件名、URL、主机名、栈、cause 一律不出现。
// 因此**不要再对它的输出做正则二次处理** —— 只会误伤。`legacySanitize()` 只在
// llm 层没提供 toPublicError 时使用。
const publicErrorModule = safeRequire('../llm/public-error.cjs');
const hasPublicError = Boolean(
  publicErrorModule && typeof publicErrorModule.toPublicError === 'function'
);

function toPublic(error) {
  if (hasPublicError) {
    const out = publicErrorModule.toPublicError(error);
    return {
      kind: typeof out.kind === 'string' ? out.kind : 'internal',
      message: typeof out.message === 'string' ? out.message.slice(0, 600) : '配置不合法',
      retryable: Boolean(out.retryable),
    };
  }
  return {
    kind: 'config',
    message: legacySanitize(error && error.message),
    retryable: false,
  };
}

function pickPublic(view) {
  const out = {};
  const missing = [];
  for (const key of PUBLIC_FIELDS) {
    if (view[key] !== undefined) out[key] = view[key];
    else missing.push(key);
  }
  // providers：两个布尔原样（Boolean 化），两个环境变量名必须是合法变量名形状才透出。
  // ⚠️ 不能对四个字段统一 Boolean() —— 那会把 'ZHIPU_API_KEY' 变成 true，页面就拿不到变量名了。
  if (out.providers && typeof out.providers === 'object') {
    const providers = {};
    for (const [name, entry] of Object.entries(out.providers)) {
      if (!entry || typeof entry !== 'object') continue;
      const shaped = {
        hasApiKey: Boolean(entry.hasApiKey),
        baseUrlConfigured: Boolean(entry.baseUrlConfigured),
      };
      for (const key of ['apiKeyEnv', 'baseUrlEnv']) {
        const value = entry[key];
        if (typeof value === 'string' && ENV_NAME_PATTERN.test(value)) shaped[key] = value;
      }
      providers[name] = shaped;
    }
    out.providers = providers;
  }
  // purposes 再过滤一次，只保留已知用途和已知字段。
  if (out.purposes && typeof out.purposes === 'object') {
    const purposes = {};
    for (const purpose of PURPOSES) {
      const entry = out.purposes[purpose];
      if (!entry || typeof entry !== 'object') continue;
      purposes[purpose] = {
        provider: typeof entry.provider === 'string' ? entry.provider : null,
        model: typeof entry.model === 'string' ? entry.model : null,
        source: typeof entry.source === 'string' ? entry.source : null,
        priced: Boolean(entry.priced),
      };
    }
    out.purposes = purposes;
  }
  // 形状漂移检测：toPublicView 少给字段时页面会显示 undefined。
  // 不猜、不补默认值，只把缺哪些字段如实报出去（页面据此提示"llm 层形状已变"）。
  out.missing_fields = missing;
  return out;
}

function createLlmBridge(options = {}) {
  const env = options.env || process.env;
  const log = options.log || (() => {});
  const configModule = safeRequire('../llm/config.cjs');
  const usageModule = safeRequire('../llm/usage.cjs');
  const clientModule = safeRequire('../llm/client.cjs');
  const canLoad = Boolean(configModule && typeof configModule.loadConfig === 'function');
  const canPublic = Boolean(configModule && typeof configModule.toPublicView === 'function');

  function load(overrides) {
    return configModule.toPublicView(configModule.loadConfig(env, overrides || null));
  }

  return {
    modules: {
      config: canLoad,
      usage: Boolean(usageModule),
      client: Boolean(clientModule),
    },
    // 只读、脱敏快照。overrides 形状：{ provider?, routes?: { <用途>: <model id> } }。
    snapshot(overrides = null) {
      if (!canLoad) {
        return { available: false, reason: 'backend/llm/config.cjs 不存在或没有 loadConfig' };
      }
      if (!canPublic) {
        return { available: false, reason: 'backend/llm/config.cjs 没有 toPublicView（拒绝自行拼装脱敏视图）' };
      }
      let view;
      try {
        view = load(overrides);
      } catch (error) {
        // 失败原因（可能含环境变量名）只进服务端日志。
        log('[admin] llm config 读取失败：', error && error.message);
        return { available: false, reason: '读取模型配置失败（详见服务端日志）' };
      }
      if (!view || typeof view !== 'object') {
        return { available: false, reason: '模型配置形状不符合预期' };
      }
      return {
        available: true,
        source: 'backend/llm/config.cjs#toPublicView',
        ...pickPublic(view),
      };
    },
    // 写入前试跑：llm 层对 override 走与 env 完全相同的校验，不合法就抛错。
    // 错误经 toPublicError 转成白名单式 { kind, message, retryable } 再交给浏览器。
    // 前端以 kind 为主文案来源、message 为补充细节；不要对 message 做正则二次处理。
    validate(overrides) {
      if (!canLoad) {
        return { ok: false, kind: 'config', message: 'llm 层不可用，无法校验', retryable: false };
      }
      try {
        load(overrides);
        return { ok: true };
      } catch (error) {
        return { ok: false, ...toPublic(error) };
      }
    },
    // 供 server.cjs 做纵深防御：把任意 llm 层错误转成可回浏览器的形状。
    toPublicError: toPublic,
    hasPublicError,
    // usage.cjs 只导出 createUsageTracker（无进程内快照），用量一律读数据库。
    usageSnapshot() {
      return null;
    },
    hasUsageTracker: Boolean(usageModule && typeof usageModule.createUsageTracker === 'function'),
  };
}

// 把 llm_model_config 的行映射成 llm 层的 override 形状：
//   { routes: { <用途>: { provider, model } } }
//
// llm 层当前（2026-12-04）的 override 允许 `provider` 与 `routes` 两个顶层键，
// `routes[purpose]` 允许 `provider` 与 `model`。所以**每个用途可以有自己的 provider**，
// 这正好对应 llm_model_config 的 (purpose, provider, model)。
// 本函数**不设置顶层 `provider`**：没被 override 的用途继续走环境变量的默认 provider，
// 不因为后台改了一行就把全局默认也改了。
//
// 规则（宁可不用 override，也不猜）：
//   - 只看 is_active = true 的行；
//   - 一行都没有 → 不 override；
//   - 同一用途有多个不同的 (provider, model) → 歧义，不 override；
//   - 用途不在已知档位 → 跳过；全部被跳过则不 override。
// 返回 { overrides, reason }，reason 用于在响应里如实说明为什么没生效。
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

module.exports = { createLlmBridge, deriveOverrides, legacySanitize, PURPOSES };
