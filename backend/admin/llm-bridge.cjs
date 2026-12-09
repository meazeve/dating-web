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

// 与 backend/llm/models.cjs#PURPOSES 保持一致（dialogue_judge / dialogue_express
// 是双分身对话拆两次调用后的两个独立档位，后台要能按用途查看/覆盖模型）。
const PURPOSES = ['extract', 'dialogue', 'dialogue_judge', 'dialogue_express', 'reason_card', 'embedding'];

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
const llmConfigModule = safeRequire('../llm/config.cjs');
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
  const fetchImpl = options.fetchImpl || fetch;
  const configModule = safeRequire('../llm/config.cjs');
  const usageModule = safeRequire('../llm/usage.cjs');
  const clientModule = safeRequire('../llm/client.cjs');
  const canLoad = Boolean(configModule && typeof configModule.loadConfig === 'function');
  const canPublic = Boolean(configModule && typeof configModule.toPublicView === 'function');

  // provider 注册表（中转站）行。**同步**快照，由 server.cjs 每次取快照/校验前刷新。
  // 为什么需要：llm 层 loadConfig(env, overrides, registry) 的动态 provider（如 openrouter）
  // 只有在 registry 里登记过 base_url 才算「已知 provider」。不传它，后台页面永远看不到
  // 这些 provider，也校验不了指向它们的路由。只存 base_url / proxy / is_active，**无密钥**。
  let registryRows = [];

  function setRegistry(rows) {
    registryRows = Array.isArray(rows) ? rows.filter(row => row && typeof row === 'object') : [];
  }

  function load(overrides) {
    // 停用（is_active=false）的 provider 不参与路由。
    const active = registryRows.filter(entry => entry.is_active !== false);
    const settings = require('../llm/provider-settings.cjs').createProviderSettings(env);
    return configModule.toPublicView(configModule.loadConfig(settings.mergeEnv(env), overrides || null, active));
  }

  return {
    modules: {
      config: canLoad,
      usage: Boolean(usageModule),
      client: Boolean(clientModule),
    },
    setRegistry,
    registrySize() {
      return registryRows.length;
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
    // 测试连接（列出模型 / 发一条最小消息）。出站调用，结果脱敏后返回。
    // apiKey 只在服务端内存中用于出站，绝不出现在返回值里；provider 报错正文也不透出。
    async probe(name, { kind = 'models', model = null } = {}) {
      if (!configModule || typeof configModule.resolveProviderCredentials !== 'function') {
        return { ok: false, kind: 'config', message: 'llm 层不可用，无法测试连接' };
      }
      let creds;
      try {
        const settings = require('../llm/provider-settings.cjs').createProviderSettings(env);
        const source = settings.mergeEnv(env);
        creds = configModule.resolveProviderCredentials(source, name, registryRows.filter(row => row.is_active !== false));
      } catch (error) {
        return { ok: false, ...toPublic(error) };
      }
      if (kind === 'models') {
        const started = Date.now();
        const result = await require('../llm/model-catalog.cjs').discoverModels({ baseUrl: creds.baseUrl, apiKey: creds.apiKey, provider: name, headers: creds.headers, fetchImpl });
        return { ...result, latencyMs: Date.now() - started };
      }
      const baseUrl = String(creds.baseUrl || '').replace(/\/+$/, '');
      const headers = { ...(creds.headers || {}), Accept: 'application/json' };
      if (creds.apiKey) headers.Authorization = `Bearer ${creds.apiKey}`;

      const startedAt = Date.now();
      const sink = require('../llm/ledger-sink.cjs').createLedgerSink(env, fetchImpl);
      const settings = require('../llm/provider-settings.cjs').createProviderSettings(env);
      const rows = settings.enrich(registryRows);
      const tracker = usageModule.createUsageTracker({ sink, retainEntries: false, prices: rows.flatMap(r => (r.models || []).map(m => ({ ...m, provider: r.name }))) });
      async function recordProbe(status, errorKind, json) {
        if (kind === 'models' || !sink) return;
        const raw = (json && json.usage) || {};
        const input = creds.wireApi === 'responses' ? raw.input_tokens : raw.prompt_tokens;
        const output = creds.wireApi === 'responses' ? raw.output_tokens : raw.completion_tokens;
        await tracker.record({ purpose: 'admin_probe', provider: name, model, endpoint: creds.wireApi === 'responses' ? 'responses' : 'chat/completions', status, errorKind, usageKnown: Number.isInteger(input) && Number.isInteger(output), promptTokens: Math.max(0, Number(input) || 0), completionTokens: Math.max(0, Number(output) || 0), latencyMs: Date.now() - startedAt, attempts: 1 });
      }
      let response;
      try {
        if (kind === 'models') {
          response = await fetchImpl(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(15000) });
        } else {
          if (!model) return { ok: false, kind: 'config', message: '缺少 model' };
          const responses = creds.wireApi === 'responses';
          response = await fetchImpl(`${baseUrl}/${responses ? 'responses' : 'chat/completions'}`, {
            method: 'POST',
            signal: AbortSignal.timeout(15000),
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify(responses
              ? { model, input: [{ role: 'user', content: 'This is a connectivity test. Reply with just: OK' }], max_output_tokens: 8, store: false, stream: false }
              : { model, messages: [{ role: 'user', content: 'This is a connectivity test. Reply with just: OK' }], max_tokens: 8 }),
          });
        }
      } catch {
        await recordProbe('error', 'network', null);
        return { ok: false, kind: 'network', message: '网络错误，无法连接上游' };
      }
      const latencyMs = Date.now() - startedAt;
      const json = await response.json().catch(() => null);

      if (!response.ok) {
        const kindOfStatus =
          response.status >= 500 ? 'server_error'
            : response.status === 401 || response.status === 403 ? 'client_error'
              : 'client_error';
        await recordProbe('error', kindOfStatus, json);
        return {
          ok: false,
          kind: kindOfStatus,
          status: response.status,
          message: `上游返回 HTTP ${response.status}`,
          latencyMs,
        };
      }

      if (kind === 'models') {
        const models = (Array.isArray(json && json.data) ? json.data : [])
          .map(m => (m && typeof m.id === 'string' ? m.id : null))
          .filter(Boolean)
          .slice(0, 200)
          .map(id => id.slice(0, 300));
        return { ok: true, models, latencyMs };
      }
      const content = creds.wireApi === 'responses'
        ? require('../llm/chat-wire.cjs').readChatContent({ wireApi: 'responses' }, json)
        : (json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content);
      if (typeof content !== 'string') {
        await recordProbe('error', 'invalid_response', json);
        return { ok: false, kind: 'invalid_response', message: '上游返回缺少有效内容', latencyMs };
      }
      await recordProbe('ok', null, json);
      return { ok: true, reply: content.replaceAll(creds.apiKey || String.fromCharCode(0), '[redacted]').slice(0, 200), latencyMs };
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

// deriveOverrides 已上移到 backend/llm/config.cjs（主运行时也要用）。这里保持导出名不变，
// 从 llm 层转发，避免 admin/server.cjs 与 llm-bridge.test.cjs 改 import 路径。
module.exports = {
  createLlmBridge,
  deriveOverrides: llmConfigModule ? llmConfigModule.deriveOverrides : null,
  legacySanitize,
  PURPOSES,
};
