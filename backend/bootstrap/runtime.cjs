'use strict';

/**
 * 组合根（集成线）
 * ------------------------------------------------------------------
 * 把五条 Lane 装到一个可运行进程里：
 *
 *   Lane A repositories (memory|supabase)
 *     + Lane B onboarding engine
 *     + Lane C matching / dialogue engine
 *     + Lane D safety engine / 产品 API 的 createApp
 *     + 可选的确定性 mock LLM（LLM_PROVIDER=mock）
 *
 * 契约：docs/MVP_CONTRACT.md §10 / §11 / §12；接线方式见 docs/INTEGRATION.md。
 *
 * 设计约束：
 *   - 零第三方依赖，CommonJS；不读密钥以外的配置、不写文件、不联网（supabase driver 只连 env 指定 URL）。
 *   - clock 形态统一：API 用 `clock()`，仓储/引擎用 `{ now() }`；本文件只做边界转换。
 *   - `createRuntime` 是同步的（启动自检失败要能同步 throw），配置快照随后由
 *     `runtime.refreshConfig()` 异步补齐并重建引擎；server 与 e2e 都 `await` 它。
 *   - 不在这里改算法：只做「接口错位」适配（clock / 扁平字段 / 枚举 / scope / 缺方法）。
 */

const { PRODUCT_DEFAULTS } = require('../core/constants.cjs');
const { createRepositories } = require('../repositories/index.cjs');
const { createApp } = require('../api/app.cjs');
const { createConfigAccessor } = require('../api/config.cjs');
const { createAuthVerifier } = require('../auth/index.cjs');
const { createOnboardingEngine } = require('../engines/onboarding/index.cjs');
const { createMatchingEngine } = require('../engines/matching/index.cjs');
const { createDialogueEngine } = require('../engines/dialogue/index.cjs');
const { createSafetyEngine } = require('../engines/safety/index.cjs');
const { createModerationAdapter } = require('../engines/safety/moderation.cjs');
const { createProviderRegistry } = require('../providers/index.cjs');
const { deriveOverrides } = require('../llm/config.cjs');

/** 引擎会读、但 PRODUCT_DEFAULTS 里没有的键（Lane B/C 局部默认值由它们自己兜底）。 */
const EXTRA_CONFIG_KEYS = Object.freeze([
  'matching.require_dialogue',
  'matching.candidate_k',
  'matching.pool_limit',
  'matching.weekly_quota',
  'matching.male_requires_review',
  'matching.dialogue_expiry_hours',
  'dialogue.max_rounds',
  'dialogue.round_timeout_ms',
  'dialogue.token_budget',
  'date.proposals_min',
  'date.proposals_max'
]);

const SILENT_LOGGER = Object.freeze({
  debug() {}, info() {}, warn() {}, error() {}
});

function normalizeClock(clock) {
  if (typeof clock === 'function') return clock;
  if (clock && typeof clock.now === 'function') return () => {
    const value = clock.now();
    return value instanceof Date ? value : new Date(value);
  };
  return () => new Date();
}

function envConfigValue(env, key) {
  const envKey = 'APP_CONFIG_' + key.replace(/[.]/g, '_').toUpperCase();
  const raw = env[envKey];
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function cloneValue(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

/**
 * 引擎用同步配置：`config.get(key)` 必须立即返回值（Lane B/C 就是这么读的）。
 * 读取顺序与 Lane D 的异步 accessor 一致：DB 快照 > 环境变量 > PRODUCT_DEFAULTS。
 */
function createEngineConfig({ env, snapshot }) {
  const state = { snapshot: snapshot || Object.create(null) };
  return {
    get(key, fallback) {
      if (Object.prototype.hasOwnProperty.call(state.snapshot, key) && state.snapshot[key] !== null) {
        return cloneValue(state.snapshot[key]);
      }
      const fromEnv = envConfigValue(env, key);
      if (fromEnv !== undefined) return fromEnv;
      const entry = PRODUCT_DEFAULTS[key];
      if (entry) return cloneValue(entry.value);
      return fallback;
    },
    setSnapshot(next) {
      state.snapshot = next || Object.create(null);
    },
    getSnapshot() {
      return state.snapshot;
    }
  };
}

/**
 * 仓储接口适配（只做形状转换，不改算法）：
 *  1. matching.createRun 只接受 weekly|manual|backfill，匹配引擎/契约用 all|user → 统一记 manual；
 *  2. matching.listEligiblePool 返回扁平画像、缺 admitted/status → 补 admitted=true、status='active'
 *     （SQL 侧已过滤 active/审核/封禁，这里只是把结论显式化，不改筛选逻辑）；
 *  3. onboarding.updateSession（Lane B 期望）→ updateSessionState（Lane A 实际提供）。
 */
function adaptRepositories(repos, options) {
  const logger = (options && options.logger) || SILENT_LOGGER;
  if (!repos) return repos;

  if (repos.matching && typeof repos.matching.createRun === 'function') {
    const createRun = repos.matching.createRun.bind(repos.matching);
    repos.matching.createRun = input => {
      const opts = input || {};
      const scope = opts.scope === 'all' || opts.scope === 'user' ? 'manual' : opts.scope;
      return createRun(Object.assign({}, opts, { scope }));
    };
  }

  if (repos.matching && typeof repos.matching.listEligiblePool === 'function') {
    const listEligiblePool = repos.matching.listEligiblePool.bind(repos.matching);
    repos.matching.listEligiblePool = async input => {
      const rows = await listEligiblePool(input);
      if (!Array.isArray(rows)) return rows;
      return rows.map(row => Object.assign({ status: 'active' }, row, {
        admitted: row && row.admitted !== undefined ? row.admitted : true
      }));
    };
  }

  if (repos.onboarding
    && typeof repos.onboarding.updateSession !== 'function'
    && typeof repos.onboarding.updateSessionState === 'function') {
    repos.onboarding.updateSession = async input => {
      const opts = input || {};
      try {
        return await repos.onboarding.updateSessionState({
          userId: opts.userId,
          sessionId: opts.sessionId,
          state: opts.state
        });
      } catch (error) {
        // 「状态不可回退」之类由仓储判定；引擎自己也有幂等覆盖层，这里不升级为致命错误。
        logger.warn('runtime.update_session_rejected', { code: error && error.code });
        return null;
      }
    };
  }

  return repos;
}

function fallbackMemoryRepositories({ clock, logger }) {
  // 只有 Lane A 完全缺失时才用 Lane D 的 dev 内存仓储（避免 API 起不来）。
  const { createMemoryRepositories } = require('../api/dev/memory-repositories.cjs');
  logger.warn('runtime.lane_a_missing_fallback', { source: 'api/dev/memory-repositories' });
  return createMemoryRepositories({ clock });
}

function withLlmGuard(engine, llm) {
  if (!engine || llm) return engine;
  const wrapped = Object.assign({}, engine);
  wrapped.postMessage = async () => {
    const error = new Error('AI 分身需要 LLM：请设置 LLM_PROVIDER=mock（或接入真实模型）');
    error.code = 'NOT_IMPLEMENTED';
    throw error;
  };
  return wrapped;
}

/**
 * 按 LLM_PROVIDER 选择 LLM 实现：
 *   - 未设置      → null（引擎降级；onboarding 报 NOT_IMPLEMENTED，matching 跳过对话）
 *   - 'mock'      → 确定性 mock（测试/E2E）
 *   - 'zhipu' / 'deepseek' / 'local' → 真实 provider（backend/llm 接入层）
 * 真实 provider 缺密钥时抛 `[llm/config] ...`，由启动自检转成清晰报错。
 */
/**
 * 运维后台登记的新供应商，密钥加密存在 LLM_PROVIDER_SETTINGS_FILE；这里并入 env 让产品 API 也能调用。
 * 环境变量里已有的同名密钥优先、内置 provider 一律跳过，所以原有供应商的凭据不可能被这个文件改写；
 * 文件缺失或损坏时降级为纯 env，绝不让启动链因此崩掉。
 */
function withManagedProviderKeys(env, logger) {
  try {
    return require('../llm/provider-settings.cjs').createProviderSettings(env).mergeEnv(env);
  } catch (error) {
    logger.warn('runtime.provider_settings_unavailable', { code: error && error.code, name: error && error.name });
    return env;
  }
}

function createLlmFromEnv(env, options) {
  const opts = options || {};
  const provider = String((env && env.LLM_PROVIDER) || '').toLowerCase();
  if (!provider) return null;
  if (provider === 'mock') {
    return require('../llm/mock.cjs').createMockLlm({ logger: opts.logger });
  }
  return require('../llm/engine-llm.cjs').createEngineLlm(withManagedProviderKeys(env, opts.logger || SILENT_LOGGER), {
    logger: opts.logger,
    overrides: opts.overrides,
    registry: opts.registry,
  });
}

function createRuntime(options) {
  const opts = options || {};
  const env = opts.env || process.env || {};
  const logger = opts.logger || SILENT_LOGGER;
  const clock = normalizeClock(opts.clock);
  const driver = String(opts.driver || env.REPOSITORY_DRIVER || 'memory').toLowerCase();

  if (env.NODE_ENV === 'production' && env.ALLOW_DEV_AUTH === '1') {
    throw new Error('生产环境禁止 ALLOW_DEV_AUTH=1');
  }
  if (driver === 'supabase') {
    if (!env.SUPABASE_URL) throw new Error('REPOSITORY_DRIVER=supabase 需要 SUPABASE_URL');
    if (!env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('REPOSITORY_DRIVER=supabase 需要 SUPABASE_SERVICE_ROLE_KEY');
  }

  const repoClock = { now: () => clock() };
  let repos;
  try {
    repos = createRepositories({ driver, env, logger, clock: repoClock });
  } catch (error) {
    if (driver !== 'memory') throw error;
    repos = fallbackMemoryRepositories({ clock, logger });
  }
  adaptRepositories(repos, { logger });

  // 只有非注入（走 env/DB）的 llm 才可在 refreshConfig 里重建；注入的（如 mock）保持不变。
  const llmFromEnv = !opts.llm;
  let llm = opts.llm || createLlmFromEnv(env, { logger });

  const config = createConfigAccessor({ repos, env });
  const engineConfig = createEngineConfig({ env, snapshot: Object.create(null) });
  const moderation = opts.moderation || createModerationAdapter({ provider: env.CONTENT_MODERATION_PROVIDER || 'mock' });
  const safety = createSafetyEngine({ repos, config, clock, logger, moderation });

  /** 引擎容器：refreshConfig 时原地重建属性，createApp 持有同一对象引用即可生效。 */
  const engines = {};
  let built = null;

  function buildEngines() {
    const onboarding = withLlmGuard(
      createOnboardingEngine({ repos, llm, config: engineConfig, clock: repoClock, logger }),
      llm
    );
    let dialogue = null;
    if (llm) {
      try {
        dialogue = createDialogueEngine({ repos, llm, config: engineConfig, clock: repoClock, logger });
      } catch (error) {
        logger.warn('runtime.dialogue_engine_failed', { code: error && error.code, name: error && error.name });
        dialogue = null;
      }
    }
    const matching = createMatchingEngine({
      repos,
      dialogue,
      config: engineConfig,
      clock: repoClock,
      logger,
      requireDialogue: Boolean(dialogue)
    });
    built = { onboarding, dialogue, matching };
    engines.onboarding = onboarding;
    engines.dialogue = dialogue;
    engines.matching = matching;
  }

  buildEngines();

  const auth = createAuthVerifier({
    supabaseUrl: env.SUPABASE_URL,
    anonKey: env.SUPABASE_ANON_KEY,
    allowDevAuth: env.ALLOW_DEV_AUTH === '1',
    nodeEnv: env.NODE_ENV,
    logger,
    clock
  });

  // 外部能力注册表：llm/auth/moderation 已就绪后生成快照，供 /api/capabilities 与 /healthz。
  const providers = opts.providers || createProviderRegistry({ env, llm, moderation, auth });

  const app = createApp({
    repos,
    engines,
    auth,
    config,
    logger,
    clock,
    env,
    moderation,
    safety,
    providers,
    llm
  });

  async function refreshLlmFromDb() {
    let overrides = null;
    let registry = [];
    if (repos.llmConfig && typeof repos.llmConfig.getActive === 'function') {
      try {
        const cfg = await repos.llmConfig.getActive();
        const derived = deriveOverrides(cfg && cfg.modelConfig);
        overrides = derived.overrides;
        registry = Array.isArray(cfg && cfg.providerRegistry)
          ? cfg.providerRegistry.filter(row => row && row.is_active !== false)
          : [];
      } catch (error) {
        logger.warn('runtime.llm_config_failed', { code: error && error.code });
        return; // 读库失败 → 保持旧 llm，不让启动因 llm 配置读取而崩
      }
    }
    try {
      const next = createLlmFromEnv(env, { logger, overrides, registry });
      if (next) llm = next;
    } catch (error) {
      // 配置非法（缺 key / base_url 不安全等）→ 保持旧 llm；日志留痕，不抛到启动链。
      logger.warn('runtime.llm_rebuild_failed', { code: error && error.code });
    }
  }

  async function refreshConfig() {
    const keys = Array.from(new Set([
      ...Object.keys(PRODUCT_DEFAULTS),
      ...EXTRA_CONFIG_KEYS
    ]));
    const snapshot = Object.create(null);
    if (repos.config && typeof repos.config.getMany === 'function') {
      try {
        const values = await repos.config.getMany(keys);
        for (const key of keys) {
          if (values && values[key] !== null && values[key] !== undefined) snapshot[key] = values[key];
        }
      } catch (error) {
        logger.warn('runtime.config_snapshot_failed', { code: error && error.code });
      }
    }
    engineConfig.setSnapshot(snapshot);
    if (llmFromEnv) {
      await refreshLlmFromDb();
    }
    buildEngines();
    return snapshot;
  }

  return {
    app,
    repos,
    engines,
    built: () => built,
    config,
    engineConfig,
    safety,
    moderation,
    auth,
    providers,
    llm,
    clock,
    logger,
    driver,
    refreshConfig
  };
}

module.exports = {
  createRuntime,
  createEngineConfig,
  createLlmFromEnv,
  adaptRepositories,
  normalizeClock,
  EXTRA_CONFIG_KEYS,
  SILENT_LOGGER
};
