'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadConfig,
  toPublicView,
  DEFAULT_ZHIPU_BASE_URL,
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
} = require('./config.cjs');
const { isRegistered } = require('./models.cjs');

const KEY = 'test-key-not-real';
const KEY2 = 'test-key-not-real-2';

test('defaults to zhipu with official base url, default timeouts and no budget cap', () => {
  const config = loadConfig({ ZHIPU_API_KEY: KEY });
  assert.equal(config.provider, 'zhipu');
  assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS, 'per-attempt timeout must use the exported default');
  assert.equal(config.totalTimeoutMs, DEFAULT_TOTAL_TIMEOUT_MS, 'total wall clock must use the exported default');
  assert.ok(
    config.totalTimeoutMs >= config.timeoutMs,
    'total budget must cover at least one full attempt'
  );
  assert.equal(config.maxRetries, 2);
  assert.equal(config.budgetCny, null, 'budget must default to unlimited');
  assert.equal(config.allowUnregisteredModels, false);
  assert.deepEqual(config.routes, {
    extract: { provider: 'zhipu', model: 'glm-4-flash-250414' },
    // team-lead 2026-12-04：分身对话是核心体验，不为省钱降级到免费档
    dialogue: { provider: 'zhipu', model: 'glm-4-air-250414' },
    // 双分身对话拆两次调用：内层判断 / 外层表达各一个档位，默认跟 dialogue 同档
    dialogue_judge: { provider: 'zhipu', model: 'glm-4-air-250414' },
    dialogue_express: { provider: 'zhipu', model: 'glm-4-air-250414' },
    reason_card: { provider: 'zhipu', model: 'glm-4-air-250414' },
    embedding: { provider: 'zhipu', model: 'embedding-3' },
  });
  assert.deepEqual(Object.keys(config.providers), ['zhipu']);
  assert.equal(config.providers.zhipu.baseUrl, DEFAULT_ZHIPU_BASE_URL);
  assert.equal(config.providers.zhipu.apiKey, KEY);
  assert.deepEqual(config.endpoints, { chat: 'chat/completions', embedding: 'embeddings' });
});

test('OpenMinds resolves its built-in Responses route and requires its key', () => {
  assert.throws(() => loadConfig({ LLM_PROVIDER_DIALOGUE: 'openminds', ZHIPU_API_KEY: KEY2 }), /LLM_API_KEY_OPENMINDS is required/);
  const config = loadConfig({ LLM_PROVIDER_DIALOGUE: 'openminds', LLM_API_KEY_OPENMINDS: KEY, ZHIPU_API_KEY: KEY2 });
  assert.equal(config.providers.openminds.baseUrl, 'https://openminds.one/v1');
  assert.equal(config.providers.openminds.wireApi, 'responses');
  assert.deepEqual(config.routes.dialogue, { provider: 'openminds', model: 'gpt-6.1-sol' });
  assert.equal(config.providers.openminds.apiKey, KEY);
});

test('missing api key is an error, never a default', () => {
  assert.throws(() => loadConfig({}), /ZHIPU_API_KEY is required to use provider "zhipu"/);
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: '   ' }),
    /ZHIPU_API_KEY is required to use provider "zhipu"/
  );
  assert.throws(
    () => loadConfig({ LLM_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: '' }),
    /DEEPSEEK_API_KEY is required to use provider "deepseek"/
  );
});

test('unknown provider is rejected wherever it appears', () => {
  assert.throws(
    () => loadConfig({ LLM_PROVIDER: 'openai', ZHIPU_API_KEY: KEY }),
    /LLM_PROVIDER must be one of/
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_PROVIDER_DIALOGUE: 'openai' }),
    /LLM_PROVIDER_DIALOGUE must be one of/
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY }, { routes: { dialogue: { provider: 'openai' } } }),
    /overrides.routes.dialogue.provider must be one of/
  );
});

test('base url must be https or loopback http', () => {
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, ZHIPU_BASE_URL: 'http://open.bigmodel.cn/api/paas/v4' }),
    /must use HTTPS outside loopback/
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, ZHIPU_BASE_URL: 'not-a-url' }),
    /is not a valid URL/
  );
  const loopback = loadConfig({
    ZHIPU_API_KEY: KEY,
    ZHIPU_BASE_URL: 'http://127.0.0.1:8000/v1/',
  });
  assert.equal(loopback.providers.zhipu.baseUrl, 'http://127.0.0.1:8000/v1', 'trailing slash is normalised away');
});

test('budget is unlimited when unset and enforced when set', () => {
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY }).budgetCny, null);
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_CNY: '' }).budgetCny, null);
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_CNY: '  ' }).budgetCny, null);
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_CNY: '0' }).budgetCny, 0);
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_CNY: '12.5' }).budgetCny, 12.5);
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_CNY: '-1' }),
    /LLM_BUDGET_CNY must be a non-negative number/
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_CNY: 'lots' }),
    /LLM_BUDGET_CNY must be a non-negative number/
  );
});

test('unpriced-call limit is unlimited when unset and enforced when set', () => {
  // 默认空 = 不限制，与 LLM_BUDGET_CNY 同样的开关风格
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY }).budgetMaxUnpricedCalls, null);
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_MAX_UNPRICED_CALLS: '' }).budgetMaxUnpricedCalls, null);
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_MAX_UNPRICED_CALLS: '  ' }).budgetMaxUnpricedCalls, null);
  // 0 是合法值：一次未计价调用都不允许
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_MAX_UNPRICED_CALLS: '0' }).budgetMaxUnpricedCalls, 0);
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_MAX_UNPRICED_CALLS: '25' }).budgetMaxUnpricedCalls, 25);
  // 必须是整数
  for (const bad of ['-1', '1.5', 'lots', '1e3']) {
    assert.throws(
      () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_MAX_UNPRICED_CALLS: bad }),
      /LLM_BUDGET_MAX_UNPRICED_CALLS must be a non-negative integer/,
      `should reject ${JSON.stringify(bad)}`
    );
  }
});

test('budget switches cannot be injected through overrides (env-only)', () => {
  for (const key of ['budgetCny', 'budgetMaxUnpricedCalls', 'timeoutMs', 'totalTimeoutMs']) {
    assert.throws(
      () => loadConfig({ ZHIPU_API_KEY: KEY }, { [key]: 1 }),
      /overrides may only contain/,
      `override key ${key} must be rejected`
    );
  }
});

test('timeout and retry knobs are validated', () => {
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_TIMEOUT_MS: '3000' }).timeoutMs, 3000);
  assert.throws(() => loadConfig({ ZHIPU_API_KEY: KEY, LLM_TIMEOUT_MS: '0' }), /positive integer/);
  assert.throws(() => loadConfig({ ZHIPU_API_KEY: KEY, LLM_TIMEOUT_MS: '8s' }), /positive integer/);

  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY }).totalTimeoutMs, DEFAULT_TOTAL_TIMEOUT_MS);
  assert.equal(
    loadConfig({ ZHIPU_API_KEY: KEY, LLM_TOTAL_TIMEOUT_MS: '2500' }).totalTimeoutMs,
    2500
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_TOTAL_TIMEOUT_MS: '0' }),
    /LLM_TOTAL_TIMEOUT_MS must be a positive integer/
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_TOTAL_TIMEOUT_MS: '8s' }),
    /LLM_TOTAL_TIMEOUT_MS must be a positive integer/
  );

  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_MAX_RETRIES: '0' }).maxRetries, 0);
  assert.throws(() => loadConfig({ ZHIPU_API_KEY: KEY, LLM_MAX_RETRIES: '9' }), /between 0 and 5/);
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_ALLOW_UNREGISTERED_MODELS: 'maybe' }),
    /must be a boolean/
  );
});

test('per-purpose model routing via env still works (backward compatible)', () => {
  const config = loadConfig({
    ZHIPU_API_KEY: KEY,
    LLM_MODEL_DIALOGUE: 'glm-4-plus',
    LLM_MODEL_REASON_CARD: 'glm-4-flashx-250414',
    LLM_MODEL_EXTRACT: 'glm-4-air-250414',
  });
  assert.deepEqual(config.routes.dialogue, { provider: 'zhipu', model: 'glm-4-plus' });
  assert.deepEqual(config.routes.reason_card, { provider: 'zhipu', model: 'glm-4-flashx-250414' });
  assert.deepEqual(config.routes.extract, { provider: 'zhipu', model: 'glm-4-air-250414' });
  assert.deepEqual(config.routes.embedding, { provider: 'zhipu', model: 'embedding-3' });
  assert.equal(config.routeSources.dialogue, 'LLM_MODEL_DIALOGUE');
  assert.equal(config.routeSources.embedding, 'builtin');
});

test('LLM_MODEL_DEFAULT still covers the chat purposes of the default provider', () => {
  const config = loadConfig({ ZHIPU_API_KEY: KEY, LLM_MODEL_DEFAULT: 'glm-4-plus' });
  assert.deepEqual(config.routes.extract, { provider: 'zhipu', model: 'glm-4-plus' });
  assert.deepEqual(config.routes.dialogue, { provider: 'zhipu', model: 'glm-4-plus' });
  assert.deepEqual(config.routes.reason_card, { provider: 'zhipu', model: 'glm-4-plus' });
  assert.deepEqual(config.routes.embedding, { provider: 'zhipu', model: 'embedding-3' });
  assert.equal(config.routeSources.dialogue, 'LLM_MODEL_DEFAULT');
});

test('mixed providers: chat on deepseek, embedding on zhipu', () => {
  const config = loadConfig({
    ZHIPU_API_KEY: KEY,
    DEEPSEEK_API_KEY: KEY2,
    LLM_PROVIDER: 'deepseek',
    LLM_MODEL_DEFAULT: 'deepseek-flash',
    LLM_PROVIDER_EMBEDDING: 'zhipu',
  });
  assert.deepEqual(config.routes.dialogue, { provider: 'deepseek', model: 'deepseek-flash' });
  assert.deepEqual(config.routes.extract, { provider: 'deepseek', model: 'deepseek-flash' });
  assert.deepEqual(config.routes.reason_card, { provider: 'deepseek', model: 'deepseek-flash' });
  // embedding 回到智谱，用智谱的内置默认 embedding-3
  assert.deepEqual(config.routes.embedding, { provider: 'zhipu', model: 'embedding-3' });
  assert.equal(config.routeSources.embedding, 'builtin');

  // 两个 provider 的凭据都要解析出来
  assert.deepEqual(Object.keys(config.providers).sort(), ['deepseek', 'zhipu']);
  assert.equal(config.providers.deepseek.apiKey, KEY2);
  assert.equal(config.providers.deepseek.baseUrl, DEFAULT_DEEPSEEK_BASE_URL);
  assert.equal(config.providers.zhipu.apiKey, KEY);
  assert.equal(config.providers.zhipu.baseUrl, DEFAULT_ZHIPU_BASE_URL);
});

test('per-purpose provider can be set for a single purpose only', () => {
  const config = loadConfig({
    ZHIPU_API_KEY: KEY,
    DEEPSEEK_API_KEY: KEY2,
    LLM_PROVIDER_DIALOGUE: 'deepseek',
    LLM_MODEL_DIALOGUE: 'deepseek-v4-pro',
  });
  assert.deepEqual(config.routes.dialogue, { provider: 'deepseek', model: 'deepseek-v4-pro' });
  assert.deepEqual(config.routes.extract, { provider: 'zhipu', model: 'glm-4-flash-250414' });
  assert.deepEqual(config.routes.embedding, { provider: 'zhipu', model: 'embedding-3' });
  assert.deepEqual(Object.keys(config.providers).sort(), ['deepseek', 'zhipu']);
});

test('LLM_MODEL_DEFAULT does not leak a model onto a different provider', () => {
  // 默认 provider 是智谱，但 dialogue 指向 deepseek：
  // LLM_MODEL_DEFAULT 是智谱模型名，不能安到 deepseek 上，必须明确报错而不是悄悄错配
  assert.throws(
    () =>
      loadConfig({
        ZHIPU_API_KEY: KEY,
        DEEPSEEK_API_KEY: KEY2,
        LLM_PROVIDER_DIALOGUE: 'deepseek',
        LLM_MODEL_DEFAULT: 'glm-4-plus',
      }),
    /No model configured for purpose "dialogue" with provider "deepseek"/
  );
});

test('qwen（千问 / 百炼）作为独立 provider 可整体切换，chat + embedding 自带默认路由', () => {
  const env = { LLM_PROVIDER: 'qwen', DASHSCOPE_API_KEY: KEY };
  const config = loadConfig(env);
  assert.equal(config.provider, 'qwen');
  assert.deepEqual(config.routes, {
    extract: { provider: 'qwen', model: 'qwen3.8-flash' },
    dialogue: { provider: 'qwen', model: 'qwen3.7-plus' },
    // 两次调用的两个新档位也在 qwen 内置默认里，切 provider 可「零 env」启动
    dialogue_judge: { provider: 'qwen', model: 'qwen3.7-plus' },
    dialogue_express: { provider: 'qwen', model: 'qwen3.7-plus' },
    reason_card: { provider: 'qwen', model: 'qwen3.7-plus' },
    embedding: { provider: 'qwen', model: 'text-embedding-v4' },
  });
  for (const purpose of Object.keys(config.routes)) {
    assert.equal(config.routeSources[purpose], 'builtin', purpose);
  }
  // 默认 base_url 含 /compatible-mode/v1，且必须是 HTTPS。
  assert.match(config.providers.qwen.baseUrl, /^https:\/\/dashscope\.aliyuncs\.com\/compatible-mode\/v1$/);
  assert.equal(config.providers.qwen.apiKeyEnv, 'DASHSCOPE_API_KEY');
  assert.equal(config.providers.qwen.baseUrlEnv, 'DASHSCOPE_BASE_URL');

  // 缺 key 时明确点名变量名，不静默降级。
  assert.throws(
    () => loadConfig({ LLM_PROVIDER: 'qwen' }),
    /DASHSCOPE_API_KEY is required to use provider "qwen"/
  );
});

test('qwen 可与其它 provider 混用：chat 走千问、embedding 仍可走智谱', () => {
  const config = loadConfig(
    {
      LLM_PROVIDER: 'qwen',
      DASHSCOPE_API_KEY: KEY,
      ZHIPU_API_KEY: 'zhipu-key',
      LLM_PROVIDER_EMBEDDING: 'zhipu',
      LLM_MODEL_EMBEDDING: 'embedding-3',
    },
    { routes: { dialogue: { model: 'qwen4-max' } } }
  );
  assert.deepEqual(config.routes.dialogue, { provider: 'qwen', model: 'qwen4-max' });
  assert.deepEqual(config.routes.embedding, { provider: 'zhipu', model: 'embedding-3' });
  // 两个被引用的 provider 都拿到凭据
  assert.deepEqual(Object.keys(config.providers).sort(), ['qwen', 'zhipu']);
});

test('千问模型按官方北京价计价（split：输入/输出分档）', () => {
  const { estimateCostCny, estimateCostBreakdown } = require('./models.cjs');
  // qwen3.8-flash：输入 ¥0.8/M、输出 ¥2.7/M
  assert.equal(estimateCostCny('qwen3.8-flash', 1_000_000, 1_000_000), 3.5);
  // text-embedding-v4：¥0.5/M 单一价
  assert.equal(estimateCostCny('text-embedding-v4', 1_000_000, 0), 0.5);
  const breakdown = estimateCostBreakdown('qwen3.7-plus', 1_000_000, 1_000_000);
  assert.equal(breakdown.type, 'split');
  assert.equal(breakdown.inputCny, 2);
  assert.equal(breakdown.outputCny, 8);
});

test('credentials are only required for providers that are actually referenced', () => {
  // 只用智谱时，DEEPSEEK_API_KEY 缺失不报错
  const config = loadConfig({ ZHIPU_API_KEY: KEY });
  assert.deepEqual(Object.keys(config.providers), ['zhipu']);
  // 一旦某个用途指向 deepseek，key 就必须存在
  assert.throws(
    () =>
      loadConfig({
        ZHIPU_API_KEY: KEY,
        LLM_PROVIDER_DIALOGUE: 'deepseek',
        LLM_MODEL_DIALOGUE: 'deepseek-flash',
      }),
    /DEEPSEEK_API_KEY is required to use provider "deepseek"/
  );
  // 默认 provider 的凭据总是先校验，不会被「某个用途没配模型」掩盖
  assert.throws(
    () => loadConfig({ LLM_PROVIDER: 'deepseek' }),
    /DEEPSEEK_API_KEY is required to use provider "deepseek"/
  );
  assert.throws(
    () => loadConfig({ LLM_PROVIDER: 'local' }),
    /LOCAL_LLM_BASE_URL is required to use provider "local"/
  );
});

test('deepseek has NO registered embedding model — the gap is still reported explicitly', () => {
  // team-lead 核实过：DeepSeek 只有两个 chat 模型。本层不编造 embedding 价格。
  assert.throws(
    () =>
      loadConfig({
        LLM_PROVIDER: 'deepseek',
        DEEPSEEK_API_KEY: KEY2,
        LLM_MODEL_DEFAULT: 'deepseek-flash',
      }),
    /Purpose "embedding" needs a embedding model, but provider "deepseek" has NO registered embedding model at all/
  );
  // 显式拿 chat 模型去填 embedding 也要明确报同一个缺口
  assert.throws(
    () =>
      loadConfig({
        LLM_PROVIDER: 'deepseek',
        DEEPSEEK_API_KEY: KEY2,
        LLM_MODEL_DEFAULT: 'deepseek-flash',
        LLM_MODEL_EMBEDDING: 'deepseek-flash',
      }),
    /has NO registered embedding model at all/
  );
  // 唯一出路：显式 opt-in + 未登记 id，此时 cost_cny 会是 null
  const config = loadConfig({
    LLM_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: KEY2,
    LLM_MODEL_DEFAULT: 'deepseek-flash',
    LLM_MODEL_EMBEDDING: 'some-deepseek-embedding',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
  });
  assert.deepEqual(config.routes.embedding, {
    provider: 'deepseek',
    model: 'some-deepseek-embedding',
  });
  assert.equal(isRegistered(config.routes.embedding.model), false);
});

test('routing rejects unknown ids, wrong provider and wrong endpoint kind', () => {
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_MODEL_DIALOGUE: 'gpt-4o' }),
    /is not in the model registry/
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_MODEL_DIALOGUE: 'embedding-3' }),
    /is a embedding model, but purpose "dialogue" needs chat\. Registered chat models for zhipu:/
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_MODEL_EMBEDDING: 'glm-4-flash-250414' }),
    /is a chat model, but purpose "embedding" needs embedding\. Registered embedding models for zhipu: embedding-3/
  );
  // 模型归属与该用途的 provider 不一致
  assert.throws(
    () =>
      loadConfig({
        ZHIPU_API_KEY: KEY,
        DEEPSEEK_API_KEY: KEY2,
        LLM_PROVIDER_DIALOGUE: 'deepseek',
        LLM_MODEL_DIALOGUE: 'glm-4-flash-250414',
      }),
    /belongs to provider "zhipu", but purpose "dialogue" is routed to provider "deepseek"/
  );
});

test('unregistered models are only accepted with an explicit opt-in', () => {
  const env = { ZHIPU_API_KEY: KEY, LLM_MODEL_DIALOGUE: 'some-unlisted-model' };
  assert.throws(() => loadConfig(env), /is not in the model registry/);
  const config = loadConfig({ ...env, LLM_ALLOW_UNREGISTERED_MODELS: 'true' });
  assert.deepEqual(config.routes.dialogue, {
    provider: 'zhipu',
    model: 'some-unlisted-model',
  });
  assert.equal(config.allowUnregisteredModels, true);
});

test('deprecated deepseek ids are refused at config time with a pointer to the replacement', () => {
  for (const [old, replacement] of [
    ['deepseek-chat', 'deepseek-flash'],
    ['deepseek-reasoner', 'deepseek-v4-pro'],
  ]) {
    assert.throws(
      () =>
        loadConfig({
          LLM_PROVIDER: 'deepseek',
          DEEPSEEK_API_KEY: KEY2,
          LLM_MODEL_DEFAULT: old,
          LLM_MODEL_EMBEDDING: 'some-deepseek-embedding',
          // 即使打开未登记模型开关，弃用 id 也必须被明确拒绝
          LLM_ALLOW_UNREGISTERED_MODELS: 'true',
        }),
      new RegExp(`Use "${replacement}"`),
      `${old} must be refused`
    );
  }
});

test('switching to a local OpenAI-compatible endpoint needs no api key', () => {
  assert.throws(() => loadConfig({ LLM_PROVIDER: 'local' }), /LOCAL_LLM_BASE_URL is required/);
  const config = loadConfig({
    LLM_PROVIDER: 'local',
    LOCAL_LLM_BASE_URL: 'http://localhost:11434/v1',
    LLM_MODEL_DEFAULT: 'qwen2.5:7b',
    LLM_MODEL_EMBEDDING: 'bge-m3',
    LLM_ALLOW_UNREGISTERED_MODELS: '1',
  });
  assert.equal(config.provider, 'local');
  assert.equal(config.providers.local.baseUrl, 'http://localhost:11434/v1');
  assert.equal(config.providers.local.apiKey, '');
  assert.deepEqual(config.routes.dialogue, { provider: 'local', model: 'qwen2.5:7b' });
});

test('a remote plain-http local endpoint is refused', () => {
  assert.throws(
    () =>
      loadConfig({
        LLM_PROVIDER: 'local',
        LOCAL_LLM_BASE_URL: 'http://10.0.0.5:8000/v1',
        LLM_MODEL_DEFAULT: 'x',
        LLM_MODEL_EMBEDDING: 'y',
        LLM_ALLOW_UNREGISTERED_MODELS: 'true',
      }),
    /must use HTTPS outside loopback/
  );
});

test('mixed providers: chat on a local model, embedding on zhipu', () => {
  const config = loadConfig({
    ZHIPU_API_KEY: KEY,
    LOCAL_LLM_BASE_URL: 'http://127.0.0.1:8000/v1',
    LLM_PROVIDER: 'local',
    LLM_MODEL_DEFAULT: 'qwen2.5:7b',
    LLM_PROVIDER_EMBEDDING: 'zhipu',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
  });
  assert.deepEqual(config.routes.dialogue, { provider: 'local', model: 'qwen2.5:7b' });
  assert.deepEqual(config.routes.embedding, { provider: 'zhipu', model: 'embedding-3' });
  assert.deepEqual(Object.keys(config.providers).sort(), ['local', 'zhipu']);
});

test('overrides accept the legacy string form (model only)', () => {
  const config = loadConfig({ ZHIPU_API_KEY: KEY }, { routes: { dialogue: 'glm-4-plus' } });
  assert.deepEqual(config.routes.dialogue, { provider: 'zhipu', model: 'glm-4-plus' });
  assert.equal(config.routeSources.dialogue, 'override');
});

test('overrides accept the object form and can switch provider per purpose', () => {
  const config = loadConfig(
    { ZHIPU_API_KEY: KEY, DEEPSEEK_API_KEY: KEY2 },
    {
      routes: {
        dialogue: { provider: 'deepseek', model: 'deepseek-v4-pro' },
        extract: { provider: 'deepseek', model: 'deepseek-flash' },
        reason_card: { provider: 'deepseek', model: 'deepseek-flash' },
      },
    }
  );
  assert.deepEqual(config.routes.dialogue, { provider: 'deepseek', model: 'deepseek-v4-pro' });
  // 没覆盖的用途保持智谱内置默认
  assert.deepEqual(config.routes.embedding, { provider: 'zhipu', model: 'embedding-3' });
  assert.deepEqual(Object.keys(config.providers).sort(), ['deepseek', 'zhipu']);
});

test('an override that changes only the provider is still validated against the env model', () => {
  // env 给 dialogue 指定了智谱模型，override 只把 provider 改成 deepseek →
  // 归属不一致必须在配置阶段报错，而不是等到调用时才发现发到了错误的 provider
  assert.throws(
    () =>
      loadConfig(
        { ZHIPU_API_KEY: KEY, DEEPSEEK_API_KEY: KEY2, LLM_MODEL_DIALOGUE: 'glm-4-plus' },
        { routes: { dialogue: { provider: 'deepseek' } } }
      ),
    /belongs to provider "zhipu", but purpose "dialogue" is routed to provider "deepseek"/
  );
  // 只覆盖 provider、且该 provider 有内置默认时，model 用内置默认
  const config = loadConfig(
    { ZHIPU_API_KEY: KEY, DEEPSEEK_API_KEY: KEY2 },
    { routes: { dialogue: { provider: 'zhipu' } } }
  );
  assert.deepEqual(config.routes.dialogue, { provider: 'zhipu', model: 'glm-4-air-250414' });
});

test('overrides only apply where set; env and builtins still fill the rest', () => {
  const config = loadConfig({ ZHIPU_API_KEY: KEY }, { routes: { dialogue: 'glm-4-plus' } });
  assert.equal(config.provider, 'zhipu');
  assert.deepEqual(config.routes.dialogue, { provider: 'zhipu', model: 'glm-4-plus' });
  assert.equal(config.routeSources.dialogue, 'override');
  assert.deepEqual(config.routes.extract, { provider: 'zhipu', model: 'glm-4-flash-250414' });
  assert.equal(config.routeSources.extract, 'builtin');
  // 空值等于没覆盖
  const blank = loadConfig({ ZHIPU_API_KEY: KEY }, { routes: { dialogue: '   ' } });
  assert.deepEqual(blank.routes.dialogue, { provider: 'zhipu', model: 'glm-4-air-250414' });
  assert.equal(blank.routeSources.dialogue, 'builtin');
  const blankObject = loadConfig({ ZHIPU_API_KEY: KEY }, { routes: { dialogue: {} } });
  assert.deepEqual(blankObject.routes.dialogue, { provider: 'zhipu', model: 'glm-4-air-250414' });
});

test('overrides go through exactly the same validation as env', () => {
  const env = { ZHIPU_API_KEY: KEY, DEEPSEEK_API_KEY: KEY2 };
  assert.throws(
    () => loadConfig(env, { routes: { dialogue: 'gpt-4o' } }),
    /is not in the model registry/
  );
  assert.throws(
    () => loadConfig(env, { routes: { embedding: 'glm-4-flash-250414' } }),
    /is a chat model, but purpose "embedding" needs embedding/
  );
  assert.throws(() => loadConfig(env, { routes: { nope: 'glm-4-plus' } }), /unknown purpose/);
  assert.throws(() => loadConfig(env, { provider: 'openai' }), /overrides.provider must be one of/);
  assert.throws(
    () => loadConfig(env, { routes: { dialogue: { provider: 'deepseek', model: 'glm-4-plus' } } }),
    /belongs to provider "zhipu", but purpose "dialogue" is routed to provider "deepseek"/
  );
  // 切到没配 key 的 provider 照样报错
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY }, { provider: 'deepseek' }),
    /DEEPSEEK_API_KEY is required to use provider "deepseek"/
  );
  // route 对象里只允许 provider / model
  assert.throws(
    () => loadConfig(env, { routes: { dialogue: { model: 'glm-4-plus', apiKey: 'leaked' } } }),
    /overrides.routes.dialogue may only contain provider, model; rejected: apiKey/
  );
  assert.throws(
    () => loadConfig(env, { routes: { dialogue: 42 } }),
    /overrides.routes.dialogue must be a model id string or \{ provider, model \}/
  );
});

test('overrides can never carry secrets, base urls, budget or safety flags', () => {
  const env = { ZHIPU_API_KEY: KEY };
  for (const overrides of [
    { apiKey: 'leaked' },
    { baseUrl: 'https://evil.example.com' },
    { budgetCny: 999 },
    { timeoutMs: 1 },
    { totalTimeoutMs: 1 },
    { allowUnregisteredModels: true },
  ]) {
    assert.throws(
      () => loadConfig(env, overrides),
      /overrides may only contain provider, routes/,
      `must reject ${JSON.stringify(overrides)}`
    );
  }
  assert.throws(() => loadConfig(env, ['provider']), /overrides must be a plain object/);
  assert.throws(
    () => loadConfig(env, { routes: 'glm-4-plus' }),
    /overrides.routes must be a plain object/
  );
});

test('toPublicView exposes per-purpose provider/model but never the key or base url', () => {
  const config = loadConfig(
    {
      ZHIPU_API_KEY: KEY,
      DEEPSEEK_API_KEY: KEY2,
      LLM_PROVIDER: 'deepseek',
      LLM_MODEL_DEFAULT: 'deepseek-flash',
      LLM_PROVIDER_EMBEDDING: 'zhipu',
      LLM_BUDGET_CNY: '20',
    },
    { routes: { dialogue: 'deepseek-v4-pro' } }
  );
  const view = toPublicView(config);

  assert.equal(view.defaultProvider, 'deepseek');
  assert.deepEqual(view.providers, {
    deepseek: {
      hasApiKey: true,
      baseUrlConfigured: true,
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      baseUrlEnv: 'DEEPSEEK_BASE_URL',
    },
    zhipu: {
      hasApiKey: true,
      baseUrlConfigured: true,
      apiKeyEnv: 'ZHIPU_API_KEY',
      baseUrlEnv: 'ZHIPU_BASE_URL',
    },
  });
  // 暴露的是环境变量**名**，绝不能是值
  assert.equal(JSON.stringify(view).includes(KEY), false);
  assert.equal(JSON.stringify(view).includes(KEY2), false);
  assert.deepEqual(Object.keys(view.purposes).sort(), [
    'dialogue',
    'dialogue_express',
    'dialogue_judge',
    'embedding',
    'extract',
    'reason_card',
  ]);
  assert.deepEqual(view.purposes.dialogue, {
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    source: 'override',
    priced: true,
  });
  assert.deepEqual(view.purposes.embedding, {
    provider: 'zhipu',
    model: 'embedding-3',
    source: 'builtin',
    priced: true,
  });
  assert.equal(view.budgetCny, 20);
  assert.equal(view.budgetCapped, true);
  assert.equal(view.budgetMaxUnpricedCalls, null, '未设 = 不限制');
  assert.equal(view.budgetMaxUnpricedCallsCapped, false);

  const serialised = JSON.stringify(view);
  assert.equal(serialised.includes(KEY), false, 'api key must never reach the view');
  assert.equal(serialised.includes(KEY2), false, 'api key must never reach the view');
  assert.equal(serialised.includes('open.bigmodel.cn'), false, 'base url must never reach the view');
  assert.equal(serialised.includes('api.deepseek.com'), false, 'base url must never reach the view');
});

test('toPublicView flags unpriced models and an uncapped budget', () => {
  const config = loadConfig({
    ZHIPU_API_KEY: KEY,
    LLM_MODEL_DIALOGUE: 'some-unlisted-model',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
  });
  const view = toPublicView(config);
  assert.equal(view.purposes.dialogue.priced, false);
  assert.equal(view.budgetCny, null);
  assert.equal(view.budgetCapped, false);
  assert.equal(view.budgetMaxUnpricedCalls, null);
  assert.equal(view.budgetMaxUnpricedCallsCapped, false);
  assert.equal(view.allowUnregisteredModels, true);

  const local = toPublicView(
    loadConfig({
      LLM_PROVIDER: 'local',
      LOCAL_LLM_BASE_URL: 'http://127.0.0.1:8000/v1',
      LLM_MODEL_DEFAULT: 'x',
      LLM_MODEL_EMBEDDING: 'y',
      LLM_ALLOW_UNREGISTERED_MODELS: 'true',
    })
  );
  assert.equal(local.providers.local.hasApiKey, false);
});

test('registry providers resolve base_url from registry and api key from env', () => {
  const registry = [
    { name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', proxy: null, is_active: true },
  ];
  const config = loadConfig(
    {
      ZHIPU_API_KEY: KEY,
      LLM_API_KEY_OPENROUTER: KEY2,
      LLM_PROVIDER_DIALOGUE: 'openrouter',
      LLM_MODEL_DIALOGUE: 'some-openrouter-model',
      LLM_ALLOW_UNREGISTERED_MODELS: 'true',
    },
    null,
    registry
  );
  assert.deepEqual(config.routes.dialogue, { provider: 'openrouter', model: 'some-openrouter-model' });
  assert.equal(config.providers.openrouter.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(config.providers.openrouter.apiKey, KEY2);
  assert.equal(config.providers.openrouter.apiKeyEnv, 'LLM_API_KEY_OPENROUTER');
  assert.equal(config.providers.openrouter.baseUrlEnv, 'LLM_BASE_URL_OPENROUTER');
});

test('registry provider on loopback http needs no api key', () => {
  const registry = [{ name: 'local2', base_url: 'http://127.0.0.1:9000/v1', is_active: true }];
  const config = loadConfig(
    {
      ZHIPU_API_KEY: KEY,
      LLM_PROVIDER_DIALOGUE: 'local2',
      LLM_MODEL_DIALOGUE: 'qwen2.5:7b',
      LLM_ALLOW_UNREGISTERED_MODELS: 'true',
    },
    null,
    registry
  );
  assert.equal(config.providers.local2.apiKey, '');
  assert.equal(config.providers.local2.baseUrl, 'http://127.0.0.1:9000/v1');
});

test('registry provider on https requires an api key from env', () => {
  const registry = [{ name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', is_active: true }];
  assert.throws(
    () =>
      loadConfig(
        {
          ZHIPU_API_KEY: KEY,
          LLM_PROVIDER_DIALOGUE: 'openrouter',
          LLM_MODEL_DIALOGUE: 'x',
          LLM_ALLOW_UNREGISTERED_MODELS: 'true',
        },
        null,
        registry
      ),
    /LLM_API_KEY_OPENROUTER is required to use provider "openrouter"/
  );
});

test('registry provider base_url falls back to LLM_BASE_URL_<NAME> env', () => {
  const registry = [{ name: 'openrouter', base_url: null, is_active: true }];
  const config = loadConfig(
    {
      ZHIPU_API_KEY: KEY,
      LLM_API_KEY_OPENROUTER: KEY2,
      LLM_BASE_URL_OPENROUTER: 'https://openrouter.ai/api/v1',
      LLM_PROVIDER_DIALOGUE: 'openrouter',
      LLM_MODEL_DIALOGUE: 'x',
      LLM_ALLOW_UNREGISTERED_MODELS: 'true',
    },
    null,
    registry
  );
  assert.equal(config.providers.openrouter.baseUrl, 'https://openrouter.ai/api/v1');
});

test('registry provider without base_url (registry or env) fails', () => {
  const registry = [{ name: 'openrouter', base_url: null, is_active: true }];
  assert.throws(
    () =>
      loadConfig(
        {
          ZHIPU_API_KEY: KEY,
          LLM_PROVIDER_DIALOGUE: 'openrouter',
          LLM_MODEL_DIALOGUE: 'x',
          LLM_ALLOW_UNREGISTERED_MODELS: 'true',
        },
        null,
        registry
      ),
    /LLM_BASE_URL_OPENROUTER is required to use provider "openrouter"/
  );
});

test('toPublicView for registry provider exposes env var names, never values', () => {
  const registry = [{ name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', is_active: true }];
  const config = loadConfig(
    {
      ZHIPU_API_KEY: KEY,
      LLM_API_KEY_OPENROUTER: KEY2,
      LLM_PROVIDER_DIALOGUE: 'openrouter',
      LLM_MODEL_DIALOGUE: 'x',
      LLM_ALLOW_UNREGISTERED_MODELS: 'true',
    },
    null,
    registry
  );
  const view = toPublicView(config);
  assert.deepEqual(view.providers.openrouter, {
    hasApiKey: true,
    baseUrlConfigured: true,
    apiKeyEnv: 'LLM_API_KEY_OPENROUTER',
    baseUrlEnv: 'LLM_BASE_URL_OPENROUTER',
  });
  const serialised = JSON.stringify(view);
  assert.equal(serialised.includes(KEY2), false, 'api key value must never reach the view');
  assert.equal(serialised.includes('openrouter.ai'), false, 'base url value must never reach the view');
});
