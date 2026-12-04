'use strict';

/**
 * Provider 注册表 + 能力快照（P0 seam）
 * ------------------------------------------------------------------
 * 目的：把「外部能力是否已接入」集中成一份可查询、可序列化的真相，
 * 供 GET /healthz、GET /api/capabilities 与运维排查复用。
 *
 * 约束：
 *   - 零依赖、CommonJS、纯计算（除 generatedAt 时间戳外无 I/O，不联网）；
 *   - 条目里**绝不**出现密钥、service_role key、DB URL、auth URL、原始 token；
 *   - 本轮没有的能力（短信/推送/对象存储/支付）统一记为 none / not_configured。
 *
 * 条目形状：{ kind, provider, mode, status, available, details? }
 *   mode:   mock | real | db | dev | none
 *   status: ok | degraded | not_configured
 */

const CAPABILITY_VERSION = 1;

const KINDS = Object.freeze([
  'llm',
  'moderation',
  'auth',
  'notification',
  'storage',
  'payment'
]);

/** 对外声明的功能开关（与路由实际存在性保持一致；不要凭感觉打开）。 */
const FEATURES = Object.freeze({
  decisionSupport: true,
  reviewQueue: true,
  weeklyScheduler: true,
  realTimeChat: false,
  payments: false
});

const LLM_REAL_PROVIDERS = Object.freeze(['zhipu', 'deepseek', 'local', 'qwen']);

function entry(kind, provider, mode, status, available, details) {
  const row = { kind, provider, mode, status, available: Boolean(available) };
  if (details !== undefined) row.details = details;
  return Object.freeze(row);
}

function normalizeName(value) {
  return String(value === undefined || value === null ? '' : value).trim().toLowerCase();
}

function llmEntry(env, llm) {
  const provider = normalizeName(env.LLM_PROVIDER);
  if (!provider) {
    return entry('llm', 'none', 'none', 'not_configured', false, { reason: 'llm_provider_unset' });
  }
  if (provider === 'mock') {
    return entry('llm', 'mock', 'mock', 'ok', true);
  }
  if (LLM_REAL_PROVIDERS.includes(provider)) {
    if (!llm) {
      return entry('llm', provider, 'real', 'not_configured', false, { reason: 'provider_not_ready' });
    }
    return entry('llm', provider, 'real', 'ok', true);
  }
  return entry('llm', provider, 'real', 'not_configured', false, { reason: 'unknown_provider' });
}

function moderationEntry(env, moderation) {
  const fromEnv = normalizeName(env.CONTENT_MODERATION_PROVIDER);
  const fromAdapter = moderation && typeof moderation.provider === 'string'
    ? normalizeName(moderation.provider)
    : '';
  const provider = fromEnv || fromAdapter || 'mock';
  if (provider === 'mock') {
    return entry('moderation', 'mock', 'mock', 'ok', true, { note: 'rule_based_mock' });
  }
  // 腾讯云/阿里云适配器只是接口占位（无网络、无密钥），不得声称已接入。
  return entry('moderation', provider, 'real', 'degraded', false, { reason: 'adapter_placeholder' });
}

function authEntry(auth) {
  const configured = Boolean(auth && auth.configured);
  const devAuthEnabled = Boolean(auth && auth.devAuthEnabled);
  if (configured) return entry('auth', 'supabase', 'real', 'ok', true, { devAuth: devAuthEnabled });
  if (devAuthEnabled) return entry('auth', 'dev', 'dev', 'ok', true, { devAuth: true });
  return entry('auth', 'none', 'none', 'not_configured', false, { devAuth: false });
}

function notificationEntry() {
  return entry('notification', 'in_app', 'db', 'ok', true, {
    channels: {
      in_app: { mode: 'db', status: 'ok', available: true },
      sms: { mode: 'none', status: 'not_configured', available: false },
      push: { mode: 'none', status: 'not_configured', available: false }
    }
  });
}

function notConfiguredEntry(kind) {
  return entry(kind, 'none', 'none', 'not_configured', false);
}

function buildEntries({ env, llm, moderation, auth }) {
  const environment = env || {};
  return {
    llm: llmEntry(environment, llm),
    moderation: moderationEntry(environment, moderation),
    auth: authEntry(auth),
    notification: notificationEntry(),
    storage: notConfiguredEntry('storage'),
    payment: notConfiguredEntry('payment')
  };
}

function overallStatusOf(entries) {
  const statuses = KINDS.map(kind => entries[kind] && entries[kind].status);
  if (statuses.includes('degraded')) return 'degraded';
  if (statuses.every(status => status === 'not_configured')) return 'not_configured';
  return 'ok';
}

/**
 * @param {{env?:object, llm?:object|null, moderation?:object|null, auth?:object|null}} [deps]
 */
function createProviderRegistry(deps) {
  const options = deps || {};
  const env = options.env || {};
  const llm = options.llm || null;
  const moderation = options.moderation || null;
  const auth = options.auth || null;

  function entries() {
    return buildEntries({ env, llm, moderation, auth });
  }

  return {
    version: CAPABILITY_VERSION,
    kinds: KINDS,
    features: FEATURES,

    get(kind) {
      if (!KINDS.includes(kind)) return null;
      return entries()[kind];
    },

    list() {
      const all = entries();
      return KINDS.map(kind => all[kind]);
    },

    /** 可序列化快照：/api/capabilities 直接复用，不含任何密钥/URL。 */
    snapshot() {
      const all = entries();
      return {
        version: CAPABILITY_VERSION,
        generatedAt: new Date().toISOString(),
        providers: all,
        overallStatus: overallStatusOf(all)
      };
    },

    overallStatus() {
      return overallStatusOf(entries());
    }
  };
}

module.exports = Object.freeze({
  createProviderRegistry,
  CAPABILITY_VERSION,
  PROVIDER_KINDS: KINDS,
  FEATURES
});
