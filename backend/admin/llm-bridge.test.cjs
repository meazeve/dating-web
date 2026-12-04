'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLlmBridge, deriveOverrides, PURPOSES } = require('./llm-bridge.cjs');

const FAKE_KEY = 'dummy-key-for-test-only';

test('读不到 llm 层时如实返回未接入，不伪造配置', () => {
  const bridge = createLlmBridge({
    env: { LLM_PROVIDER: 'zhipu' }, // 缺 ZHIPU_API_KEY，loadConfig 会抛
    log: () => {},
  });
  const snapshot = bridge.snapshot();
  assert.equal(snapshot.available, false);
  assert.match(snapshot.reason, /读取模型配置失败/);
  assert.equal(snapshot.purposes, undefined);
});

test('脱敏快照只含白名单字段，绝不含 apiKey / baseUrl 的值', () => {
  const bridge = createLlmBridge({
    env: { LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: FAKE_KEY },
    log: () => {},
  });
  const snapshot = bridge.snapshot();
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.source, 'backend/llm/config.cjs#toPublicView');
  assert.equal(snapshot.defaultProvider, 'zhipu');
  assert.equal(snapshot.providers.zhipu.hasApiKey, true);
  assert.equal(snapshot.providers.zhipu.baseUrlConfigured, true);
  // 布尔 + 环境变量**名**（不是值）。apiKeyEnv / baseUrlEnv 是 2026-12-04 llm 层追加的形状，
  // 运维靠它知道缺 key 时该配哪个变量，所以必须透出。
  assert.equal(snapshot.providers.zhipu.apiKeyEnv, 'ZHIPU_API_KEY');
  assert.equal(snapshot.providers.zhipu.baseUrlEnv, 'ZHIPU_BASE_URL');
  assert.deepEqual(Object.keys(snapshot.providers.zhipu).sort(),
    ['apiKeyEnv', 'baseUrlConfigured', 'baseUrlEnv', 'hasApiKey']);
  assert.equal('apiKey' in snapshot, false);
  assert.equal('baseUrl' in snapshot, false);
  // 关键：下面两条是**值**不泄露的断言，字段集放宽后它们仍然生效。
  assert.equal(JSON.stringify(snapshot).includes(FAKE_KEY), false);
  assert.equal(JSON.stringify(snapshot).includes('open.bigmodel.cn'), false);

  for (const purpose of PURPOSES) {
    const entry = snapshot.purposes[purpose];
    assert.ok(entry, purpose);
    assert.equal(typeof entry.model, 'string');
    assert.equal(typeof entry.priced, 'boolean');
    assert.deepEqual(Object.keys(entry).sort(), ['model', 'priced', 'provider', 'source']);
  }
  // 预算：llm 层自己的 env 预算，如实透出是否封顶。
  assert.equal(snapshot.budgetCapped, false);
  assert.equal(snapshot.budgetCny, null);
});

test('形状断言：toPublicView 的字段与白名单一致，缺字段会被如实报出', () => {
  const bridge = createLlmBridge({
    env: { LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: FAKE_KEY },
    log: () => {},
  });
  const snapshot = bridge.snapshot();
  assert.equal(snapshot.available, true);
  // 当前 llm 层形状下不应缺字段（少字段页面会显示 undefined，必须能被发现）。
  assert.deepEqual(snapshot.missing_fields, []);
  // 只允许白名单字段 + 我们自己加的元信息键。
  const allowed = new Set([
    'available', 'source', 'missing_fields',
    'defaultProvider', 'providers', 'purposes',
    'timeoutMs', 'totalTimeoutMs', 'maxRetries',
    'budgetCny', 'budgetCapped', 'allowUnregisteredModels',
    // 第二道熔断开关（llm 层 2026-12-04 追加）：未计价调用上限，null = 不限制。
    // 运维要看它才知道「未计价调用有没有被熔断保护」，所以必须透出。
    'budgetMaxUnpricedCalls', 'budgetMaxUnpricedCallsCapped',
  ]);
  for (const key of Object.keys(snapshot)) {
    assert.ok(allowed.has(key), `意外字段 ${key}`);
  }
  // 旧的 `provider` 顶层键如果又出现，说明 llm 层形状回退了 —— 白名单里没有它。
  assert.equal('provider' in snapshot, false);
  // defaultProvider 必须是 providers 里的一个名字。
  assert.equal(Object.keys(snapshot.providers).includes(snapshot.defaultProvider), true);
  for (const purpose of PURPOSES) {
    const entry = snapshot.purposes[purpose];
    assert.equal(Object.keys(snapshot.providers).includes(entry.provider), true, purpose);
  }
});

test('llm 层预算是封顶时如实透出', () => {
  const bridge = createLlmBridge({
    env: { LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: FAKE_KEY, LLM_BUDGET_CNY: '100' },
    log: () => {},
  });
  const snapshot = bridge.snapshot();
  assert.equal(snapshot.budgetCapped, true);
  assert.equal(snapshot.budgetCny, 100);
});

test('用途档位可以被环境变量覆盖，快照如实反映', () => {
  const bridge = createLlmBridge({
    env: { LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: FAKE_KEY, LLM_MODEL_EXTRACT: 'glm-4-plus' },
    log: () => {},
  });
  const snapshot = bridge.snapshot();
  assert.equal(snapshot.purposes.extract.model, 'glm-4-plus');
  assert.notEqual(snapshot.purposes.extract.source, 'builtin');
});

test('usage.cjs 没有进程内快照接口时返回 null（用量一律读数据库）', () => {
  const bridge = createLlmBridge({ env: {}, log: () => {} });
  assert.equal(bridge.usageSnapshot(), null);
  assert.equal(typeof bridge.hasUsageTracker, 'boolean');
});

test('validate：用 llm 层的同一套校验试跑 override', () => {
  const bridge = createLlmBridge({
    env: { LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: FAKE_KEY },
    log: () => {},
  });
  assert.deepEqual(
    bridge.validate({ routes: { extract: { provider: 'zhipu', model: 'glm-4-plus' } } }),
    { ok: true }
  );
  const bad = bridge.validate({ routes: { extract: { provider: 'zhipu', model: 'not-a-real-model' } } });
  assert.equal(bad.ok, false);
  assert.ok(bad.message.length > 0);
  // 失败时必须带 llm 层的 kind / retryable（由 toPublicError 给出，不自己猜）。
  assert.equal(typeof bad.kind, 'string');
  assert.equal(typeof bad.retryable, 'boolean');
  // override 只允许 provider 与 routes（routes[purpose] 只允许 provider 与 model）：
  // 传密钥类键必须被 llm 层拒绝。
  assert.equal(bridge.validate({ apiKey: 'x' }).ok, false);
  assert.equal(bridge.validate({ routes: { extract: { apiKey: 'x' } } }).ok, false);
  assert.equal(bridge.validate({ budgetCny: 1 }).ok, false);
});

test('validate 的错误信息走 llm 层 toPublicError，不泄露内部路径', () => {
  const bridge = createLlmBridge({
    env: { LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: FAKE_KEY },
    log: () => {},
  });
  assert.equal(bridge.hasPublicError, true, 'backend/llm/public-error.cjs#toPublicError 应可用');
  const bad = bridge.validate({ routes: { extract: { provider: 'zhipu', model: 'not-a-real-model' } } });
  assert.equal(bad.ok, false);
  const text = JSON.stringify(bad);
  assert.equal(/\.cjs/.test(text), false);
  assert.equal(/\/srv|[A-Za-z]:\\\\/.test(text), false);
  assert.equal(text.includes(FAKE_KEY), false);
  // 对操作者有用的信息要留着。
  assert.ok(bad.message.length > 0);
});

test('toPublicError 对外可用，且对非字符串 message 不崩', () => {
  const bridge = createLlmBridge({ env: {}, log: () => {} });
  const shaped = bridge.toPublicError({ message: 'see /srv/app/backend/llm/config.cjs' });
  assert.equal(typeof shaped.kind, 'string');
  assert.equal(typeof shaped.retryable, 'boolean');
  assert.equal(shaped.message.includes('/srv/app'), false);
  assert.equal(bridge.toPublicError({}).message.length > 0, true);
  assert.equal(bridge.toPublicError(null).message.length > 0, true);
});

test('legacySanitize 兜底层能抹掉 toPublicError 不覆盖的相对路径模块名', () => {
  const { legacySanitize } = require('./llm-bridge.cjs');
  assert.equal(legacySanitize('see `./rel/y.js` and backend/llm/models.cjs').includes('y.js'), false);
  assert.equal(legacySanitize('see `./rel/y.js`').includes('models.cjs'), false);
  assert.equal(legacySanitize('Registered: glm-4-plus').includes('glm-4-plus'), true);
  assert.equal(legacySanitize(undefined), '配置不合法');
});

test('validate 在 llm 层不可用时返回失败而不是抛错', () => {
  const bridge = createLlmBridge({ env: {}, log: () => {} });
  const result = bridge.validate({ routes: { extract: { provider: 'zhipu', model: 'glm-4-flash' } } });
  assert.equal(result.ok, false);
});

test('deriveOverrides：把 llm_model_config 行映射成 per-purpose { provider, model }', () => {
  const rows = [
    { purpose: 'extract', provider: 'zhipu', model: 'glm-4-flash', is_active: true },
    { purpose: 'dialogue', provider: 'zhipu', model: 'glm-4-plus', is_active: true },
    { purpose: 'extract', provider: 'zhipu', model: 'glm-4-plus', is_active: false },
  ];
  const result = deriveOverrides(rows);
  assert.deepEqual(result.overrides, {
    routes: {
      extract: { provider: 'zhipu', model: 'glm-4-flash' },
      dialogue: { provider: 'zhipu', model: 'glm-4-plus' },
    },
  });
  assert.equal(result.reason, null);
});

test('deriveOverrides：不同用途可以用不同 provider（llm 层支持 per-purpose provider）', () => {
  const result = deriveOverrides([
    { purpose: 'extract', provider: 'zhipu', model: 'glm-4-flash', is_active: true },
    { purpose: 'dialogue', provider: 'deepseek', model: 'deepseek-flash', is_active: true },
  ]);
  assert.equal(result.overrides.routes.extract.provider, 'zhipu');
  assert.equal(result.overrides.routes.dialogue.provider, 'deepseek');
  // 不设置顶层 provider：没被 override 的用途继续走环境变量默认值。
  assert.equal('provider' in result.overrides, false);
});

test('deriveOverrides：歧义或空配置时不 override，并给出原因', () => {
  assert.equal(deriveOverrides([]).overrides, null);
  assert.match(deriveOverrides([]).reason, /没有启用中的配置/);
  assert.equal(deriveOverrides([{ purpose: 'extract', provider: 'zhipu', model: 'm', is_active: false }]).overrides, null);

  const multiModel = deriveOverrides([
    { purpose: 'extract', provider: 'zhipu', model: 'a', is_active: true },
    { purpose: 'extract', provider: 'zhipu', model: 'b', is_active: true },
  ]);
  assert.equal(multiModel.overrides, null);
  assert.match(multiModel.reason, /多个启用中的配置/);

  const unknownPurpose = deriveOverrides([{ purpose: 'nope', provider: 'zhipu', model: 'a', is_active: true }]);
  assert.equal(unknownPurpose.overrides, null);
  assert.match(unknownPurpose.reason, /已知用途/);
});

test('deriveOverrides：同一用途重复但相同的行不算歧义', () => {
  const result = deriveOverrides([
    { purpose: 'extract', provider: 'zhipu', model: 'a', is_active: true },
    { purpose: 'extract', provider: 'zhipu', model: 'a', is_active: true },
  ]);
  assert.deepEqual(result.overrides, { routes: { extract: { provider: 'zhipu', model: 'a' } } });
});

test('deriveOverrides：结果只含 llm 层允许的键', () => {
  const result = deriveOverrides([
    { purpose: 'extract', provider: 'zhipu', model: 'a', is_active: true, params: { x: 1 }, budget_cny: 9 },
  ]);
  assert.deepEqual(Object.keys(result.overrides), ['routes']);
  for (const [purpose, entry] of Object.entries(result.overrides.routes)) {
    assert.ok(PURPOSES.includes(purpose));
    assert.deepEqual(Object.keys(entry).sort(), ['model', 'provider']);
  }
});
