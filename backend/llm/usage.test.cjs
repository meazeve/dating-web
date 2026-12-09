'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUsageTracker, toLedgerRow, assertLedgerInvariants } = require('./usage.cjs');
const { ERROR_KINDS, ENDPOINT_VALUES, USAGE_STATUSES } = require('./models.cjs');

function entry(overrides = {}) {
  return {
    purpose: 'dialogue',
    provider: 'zhipu',
    model: 'glm-4-flash-250414',
    endpoint: 'chat/completions',
    status: 'ok',
    promptTokens: 0,
    completionTokens: 0,
    latencyMs: 12,
    attempts: 1,
    requestId: 'req-1',
    ...overrides,
  };
}

test('records tokens and estimates cost from the registry price', async () => {
  const tracker = createUsageTracker({ now: () => new Date('2026-12-04T00:00:00Z') });
  const recorded = await tracker.record(
    entry({ model: 'glm-4-air-250414', promptTokens: 600_000, completionTokens: 400_000 })
  );
  assert.equal(recorded.promptTokens, 600_000);
  assert.equal(recorded.completionTokens, 400_000);
  assert.equal(recorded.totalTokens, 1_000_000);
  assert.equal(recorded.costCny, 0.5);
  assert.equal(recorded.priced, true);
  assert.equal(recorded.at, '2026-12-04T00:00:00.000Z');
  assert.equal(tracker.totalCostCny(), 0.5);
  assert.equal(tracker.entries().length, 1);
});

test('free tier costs exactly zero, not null', async () => {
  const tracker = createUsageTracker();
  const recorded = await tracker.record(
    entry({ model: 'glm-4-flash-250414', promptTokens: 9000, completionTokens: 1000 })
  );
  assert.equal(recorded.costCny, 0);
  assert.equal(recorded.priced, true);
});

test('unregistered models record cost_cny as null instead of pretending to be free', async () => {
  const tracker = createUsageTracker();
  const recorded = await tracker.record(
    entry({ model: 'deepseek-chat', promptTokens: 1000, completionTokens: 500 })
  );
  assert.equal(recorded.costCny, null);
  assert.equal(recorded.priced, false);
  assert.equal(tracker.totalCostCny(), 0);
  const summary = tracker.summary();
  assert.equal(summary.unpricedCalls, 1);
  assert.equal(summary.byModel['deepseek-chat'].unpricedCalls, 1);
});

test('total_tokens is derived when the provider omits it', async () => {
  const tracker = createUsageTracker();
  const recorded = await tracker.record(
    entry({ model: 'glm-4-plus', promptTokens: 1500, completionTokens: 500, totalTokens: undefined })
  );
  assert.equal(recorded.totalTokens, 2000);
  assert.equal(recorded.costCny, 0.01);
});

test('failed calls are still recorded, with zero tokens and an unknown cost', async () => {
  const tracker = createUsageTracker();
  const recorded = await tracker.record(
    entry({ status: 'error', errorKind: 'rate_limited', promptTokens: 0, completionTokens: 0 })
  );
  assert.equal(recorded.status, 'error');
  assert.equal(recorded.errorKind, 'rate_limited');
  assert.equal(recorded.totalTokens, 0);
  assert.equal(recorded.costCny, null, 'a failed call may or may not have been billed upstream');
  assert.equal(recorded.priced, false);
  assert.equal(tracker.totalCostCny(), 0);
  assert.equal(tracker.summary().errorCalls, 1);
});

test('no budget cap means never over budget, however much is spent', async () => {
  const tracker = createUsageTracker({ budgetCny: null });
  assert.equal(tracker.isOverBudget(), false);
  assert.equal(tracker.remainingBudgetCny(), null);
  await tracker.record(entry({ model: 'glm-4-airx', promptTokens: 50_000_000, completionTokens: 0 }));
  assert.equal(tracker.totalCostCny(), 500);
  assert.equal(tracker.isOverBudget(), false, 'unlimited budget must never trip the breaker');
  assert.equal(tracker.remainingBudgetCny(), null);
});

test('a configured budget trips the breaker once spend reaches it', async () => {
  const tracker = createUsageTracker({ budgetCny: 0.01 });
  assert.equal(tracker.isOverBudget(), false);
  assert.equal(tracker.remainingBudgetCny(), 0.01);

  await tracker.record(entry({ model: 'glm-4-plus', promptTokens: 1000, completionTokens: 0 }));
  assert.equal(tracker.totalCostCny(), 0.005);
  assert.equal(tracker.isOverBudget(), false);
  assert.equal(tracker.remainingBudgetCny(), 0.005);

  await tracker.record(entry({ model: 'glm-4-plus', promptTokens: 1000, completionTokens: 0 }));
  assert.equal(tracker.totalCostCny(), 0.01);
  assert.equal(tracker.isOverBudget(), true);
  assert.equal(tracker.remainingBudgetCny(), 0);
  assert.equal(tracker.summary().overBudget, true);
});

test('budget of zero blocks immediately', async () => {
  const tracker = createUsageTracker({ budgetCny: 0 });
  assert.equal(tracker.isOverBudget(), true);
});

test('invalid budget and sink failure mode are rejected', () => {
  assert.throws(() => createUsageTracker({ budgetCny: -1 }), /budgetCny must be null/);
  assert.throws(() => createUsageTracker({ budgetCny: 'lots' }), /budgetCny must be null/);
  assert.throws(() => createUsageTracker({ sinkFailureMode: 'log' }), /sinkFailureMode/);
});

test('the injected sink receives every entry and does not need a database', async () => {
  const seen = [];
  const tracker = createUsageTracker({ sink: async e => { seen.push(e); } });
  await tracker.record(entry({ purpose: 'extract', promptTokens: 10, completionTokens: 5 }));
  await tracker.record(entry({ purpose: 'dialogue', promptTokens: 20, completionTokens: 5 }));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].purpose, 'extract');
  assert.equal(seen[1].purpose, 'dialogue');
  assert.equal(tracker.summary().calls, 2);
});

test('sink failures propagate by default so billing is never silently dropped', async () => {
  const tracker = createUsageTracker({
    sink: async () => { throw new Error('db down'); },
  });
  await assert.rejects(() => tracker.record(entry()), /db down/);

  const tolerant = createUsageTracker({
    sink: async () => { throw new Error('db down'); },
    sinkFailureMode: 'ignore',
  });
  const recorded = await tolerant.record(entry());
  assert.equal(recorded.status, 'ok');
  assert.equal(tolerant.entries().length, 1);
});

test('summary aggregates by purpose and by model', async () => {
  const tracker = createUsageTracker();
  await tracker.record(entry({ purpose: 'dialogue', model: 'glm-4-flash-250414', promptTokens: 1000, completionTokens: 0 }));
  await tracker.record(entry({ purpose: 'dialogue', model: 'glm-4-plus', promptTokens: 1_000_000, completionTokens: 0 }));
  await tracker.record(entry({ purpose: 'reason_card', model: 'glm-4-air-250414', promptTokens: 1_000_000, completionTokens: 0 }));
  await tracker.record(entry({ purpose: 'embedding', model: 'embedding-3', endpoint: 'embeddings', promptTokens: 2_000_000, completionTokens: 0 }));

  const summary = tracker.summary();
  assert.equal(summary.calls, 4);
  assert.equal(summary.okCalls, 4);
  assert.equal(summary.totalTokens, 4_001_000);
  assert.equal(summary.totalCostCny, 6.5);
  assert.equal(summary.byPurpose.dialogue.costCny, 5);
  assert.equal(summary.byPurpose.dialogue.calls, 2);
  assert.equal(summary.byPurpose.reason_card.costCny, 0.5);
  assert.equal(summary.byPurpose.embedding.costCny, 1);
  assert.equal(summary.byModel['glm-4-plus'].costCny, 5);
  assert.equal(summary.byModel['glm-4-flash-250414'].costCny, 0);
});

test('entries() returns copies so callers cannot corrupt the ledger', async () => {
  const tracker = createUsageTracker();
  await tracker.record(entry({ promptTokens: 1, completionTokens: 1 }));
  const copy = tracker.entries()[0];
  copy.costCny = 999;
  copy.purpose = 'tampered';
  assert.equal(tracker.entries()[0].purpose, 'dialogue');
  assert.equal(tracker.entries()[0].costCny, 0);
});

test('a request id is always present so the ledger idempotency key is never null', async () => {
  const tracker = createUsageTracker();
  const generated = await tracker.record(entry({ requestId: undefined }));
  assert.match(generated.requestId, /^[0-9a-f-]{36}$/);
  const blank = await tracker.record(entry({ requestId: '   ' }));
  assert.match(blank.requestId, /^[0-9a-f-]{36}$/);
  const explicit = await tracker.record(entry({ requestId: 'req-explicit' }));
  assert.equal(explicit.requestId, 'req-explicit');
  // 两次自动生成的 id 必须不同，否则会撞幂等唯一约束
  assert.notEqual(generated.requestId, blank.requestId);
});

test('total_tokens is always prompt + completion, matching the ledger CHECK constraint', async () => {
  const tracker = createUsageTracker();
  const lying = await tracker.record(
    entry({ promptTokens: 100, completionTokens: 50, totalTokens: 999 })
  );
  assert.equal(lying.totalTokens, 150);
  assert.equal(lying.totalTokens, lying.promptTokens + lying.completionTokens);
  assert.equal(lying.reportedTotalTokens, 999, 'the provider value is kept for triage');
});

test('deepseek split pricing is applied through the tracker', async () => {
  const tracker = createUsageTracker();
  const recorded = await tracker.record(
    entry({
      provider: 'deepseek',
      model: 'deepseek-flash',
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
      promptCacheHitTokens: 900_000,
      promptCacheMissTokens: 100_000,
    })
  );
  // 输入 ¥2/M（缓存未命中）+ 输出 ¥8/M
  assert.equal(recorded.costCny, 10);
  assert.equal(recorded.promptCacheHitTokens, 900_000);
  assert.equal(recorded.priced, true);
});

test('toLedgerRow mirrors the p3_record_llm_usage parameters', async () => {
  const tracker = createUsageTracker({ now: () => new Date('2026-12-04T00:00:00Z') });
  const recorded = await tracker.record(
    entry({
      model: 'glm-4-air-250414',
      promptTokens: 600_000,
      completionTokens: 400_000,
      userId: 'user-42',
      requestId: 'req-1',
    })
  );
  assert.deepEqual(toLedgerRow(recorded), {
    p_request_id: 'req-1',
    p_user_id: 'user-42',
    p_purpose: 'dialogue',
    p_provider: 'zhipu',
    p_model: 'glm-4-air-250414',
    p_endpoint: 'chat/completions',
    p_prompt_tokens: 600_000,
    p_completion_tokens: 400_000,
    p_total_tokens: 1_000_000,
    p_cost_cny: 0.5,
    p_priced: true,
    p_status: 'ok',
    p_error_kind: null,
    p_latency_ms: 12,
    p_attempts: 1,
    p_created_at: '2026-12-04T00:00:00.000Z',
  });
});

test('every entry shape this layer can produce satisfies the p3_admin check constraints', async () => {
  const tracker = createUsageTracker();
  const shapes = [
    // 成功 · 已核价
    entry({ model: 'glm-4-air-250414', promptTokens: 100, completionTokens: 50 }),
    // 成功 · 免费档（cost 恰好为 0，priced 仍为 true）
    entry({ model: 'glm-4-flash-250414', promptTokens: 100, completionTokens: 50 }),
    // 成功 · 未核价模型 → cost null + priced false
    entry({ model: 'deepseek-chat', promptTokens: 100, completionTokens: 50 }),
    // 成功 · split 计价
    entry({ provider: 'deepseek', model: 'deepseek-flash', promptTokens: 10, completionTokens: 20 }),
    // 失败 · 各种 errorKind
    ...ERROR_KINDS.map(kind =>
      entry({ status: 'error', errorKind: kind, promptTokens: 0, completionTokens: 0 })
    ),
    // embedding 端点
    entry({ purpose: 'embedding', model: 'embedding-3', endpoint: 'embeddings', completionTokens: 0 }),
    // 重试过的调用
    entry({ attempts: 3, latencyMs: 0 }),
  ];

  for (const shape of shapes) {
    const recorded = await tracker.record(shape);
    const problems = assertLedgerInvariants(toLedgerRow(recorded));
    assert.deepEqual(
      problems,
      [],
      `entry ${JSON.stringify({ status: recorded.status, errorKind: recorded.errorKind, model: recorded.model })} must satisfy the ledger constraints`
    );
  }
});

test('assertLedgerInvariants catches each p3_admin check constraint violation', () => {
  const good = {
    p_request_id: 'req-1',
    p_user_id: null,
    p_purpose: 'dialogue',
    p_provider: 'zhipu',
    p_model: 'glm-4-air-250414',
    p_endpoint: 'chat/completions',
    p_prompt_tokens: 100,
    p_completion_tokens: 50,
    p_total_tokens: 150,
    p_cost_cny: 0.000075,
    p_priced: true,
    p_status: 'ok',
    p_error_kind: null,
    p_latency_ms: 12,
    p_attempts: 1,
    p_created_at: '2026-12-04T00:00:00.000Z',
  };
  assert.deepEqual(assertLedgerInvariants(good), []);

  const cases = [
    [{ p_status: 'succeeded' }, /status "succeeded" not in/],
    [{ p_status: 'error' }, /must equal \(error_kind is null\)/],
    [{ p_error_kind: 'timeout' }, /must equal \(error_kind is null\)/],
    [{ p_status: 'error', p_error_kind: 'unknown' }, /error_kind "unknown" not in/],
    [{ p_endpoint: 'v1/chat' }, /endpoint "v1\/chat" not in/],
    [{ p_total_tokens: 999 }, /total_tokens 999 != /],
    [{ p_cost_cny: null }, /\(cost_cny is not null\) must equal priced/],
    [{ p_priced: false }, /\(cost_cny is not null\) must equal priced/],
    [{ p_cost_cny: -1 }, /must be >= 0/],
    [{ p_attempts: 0 }, /attempts 0 must be >= 1/],
    [{ p_latency_ms: -5 }, /latency_ms -5 must be >= 0/],
  ];
  for (const [patch, pattern] of cases) {
    const problems = assertLedgerInvariants({ ...good, ...patch });
    assert.ok(
      problems.some(problem => pattern.test(problem)),
      `patch ${JSON.stringify(patch)} must be caught, got ${JSON.stringify(problems)}`
    );
  }
});

test('assertLedgerInvariants 覆盖 db-auth 追加的列约束（token>=0 / 长度 / numeric 上界）', () => {
  const good = {
    p_request_id: 'req-1',
    p_user_id: null,
    p_purpose: 'dialogue',
    p_provider: 'zhipu',
    p_model: 'glm-4-air-250414',
    p_endpoint: 'chat/completions',
    p_prompt_tokens: 100,
    p_completion_tokens: 50,
    p_total_tokens: 150,
    p_cost_cny: 0.000075,
    p_priced: true,
    p_status: 'ok',
    p_error_kind: null,
    p_latency_ms: 12,
    p_attempts: 1,
    p_created_at: '2026-12-04T00:00:00.000Z',
  };
  assert.deepEqual(assertLedgerInvariants(good), [], '合法行必须零违规');

  const cases = [
    // token 列各自 >= 0
    [{ p_prompt_tokens: -1, p_total_tokens: 49 }, /prompt_tokens -1 must be >= 0/],
    [{ p_completion_tokens: -1, p_total_tokens: 99 }, /completion_tokens -1 must be >= 0/],
    // 字符串长度 1..60 / 1..60 / 1..120
    [{ p_purpose: '' }, /purpose must be a string of length 1\.\.60/],
    [{ p_purpose: 'x'.repeat(61) }, /purpose must be a string of length 1\.\.60/],
    [{ p_provider: '' }, /provider must be a string of length 1\.\.60/],
    [{ p_provider: 'y'.repeat(61) }, /provider must be a string of length 1\.\.60/],
    [{ p_model: '' }, /model must be a string of length 1\.\.120/],
    [{ p_model: 'z'.repeat(121) }, /model must be a string of length 1\.\.120/],
    // numeric(18,10) 整数容量：整数部分最多 8 位
    [{ p_cost_cny: 100_000_000 }, /exceeds numeric\(18,10\) integer capacity/],
    // numeric(18,10) 小数容量：超过 10 位会被 Postgres 静默四舍五入（不报错）
    [{ p_cost_cny: 0.12345678901 }, /has 11 decimal places, exceeding numeric\(18,10\) scale 10/],
  ];
  for (const [patch, pattern] of cases) {
    const problems = assertLedgerInvariants({ ...good, ...patch });
    assert.ok(
      problems.some(problem => pattern.test(problem)),
      `patch ${JSON.stringify(patch)} must be caught, got ${JSON.stringify(problems)}`
    );
  }

  // 边界值必须通过：正好 60 / 120 字符、cost_cny 恰在容量边界内
  const atLimit = assertLedgerInvariants({
    ...good,
    p_purpose: 'p'.repeat(60),
    p_provider: 'v'.repeat(60),
    p_model: 'm'.repeat(120),
    p_cost_cny: 99_999_999.999_999_99,
  });
  assert.deepEqual(atLimit, [], '边界值必须通过');

  // 正好 10 位小数必须通过（容量边界，不是业务阈值）
  assert.deepEqual(
    assertLedgerInvariants({ ...good, p_cost_cny: 0.1234567891 }),
    [],
    'exactly 10 decimal places must pass'
  );
});

test('numeric(18,10) 容量校验是存储约束，不是业务阈值（不得误伤真实大批量调用）', () => {
  const good = {
    p_request_id: 'req-1',
    p_user_id: null,
    p_purpose: 'dialogue',
    p_provider: 'zhipu',
    p_model: 'glm-4-air-250414',
    p_endpoint: 'chat/completions',
    p_prompt_tokens: 100,
    p_completion_tokens: 50,
    p_total_tokens: 150,
    p_cost_cny: 0.000075,
    p_priced: true,
    p_status: 'ok',
    p_error_kind: null,
    p_latency_ms: 12,
    p_attempts: 1,
    p_created_at: '2026-12-04T00:00:00.000Z',
  };
  // 真实的大批量调用成本可以很大 —— 只要没超出列容量就必须放行。
  // 这里刻意放一个「看起来很多」但合法的值，防止有人顺手加业务阈值。
  for (const legit of [1, 1000, 999_999, 12_345_678.1234567891]) {
    assert.deepEqual(
      assertLedgerInvariants({ ...good, p_cost_cny: legit }),
      [],
      `cost_cny ${legit} is within numeric(18,10) capacity and must not be rejected`
    );
  }
  // 本层 estimateCostCny 用 toFixed(8)，恒 ≤ 8 位小数 —— 正常路径永不触发小数位检查
  const { estimateCostCny } = require('./models.cjs');
  for (const [model, p, c] of [
    ['glm-4-flashx-250414', 1, 0],
    ['glm-4-air-250414', 1, 0],
    ['embedding-3', 1, 0],
    ['glm-4-plus', 123_456_789, 987_654_321],
  ]) {
    const cost = estimateCostCny(model, p, c);
    const [, fraction = ''] = String(cost).split('.');
    assert.ok(fraction.length <= 8, `${model} cost ${cost} must have <= 8 decimals`);
    assert.deepEqual(
      assertLedgerInvariants({ ...good, p_cost_cny: cost }),
      [],
      `real estimate ${cost} must pass`
    );
  }
});

test('8 位小数的小成本不再被 numeric(12,6) 截断（team-lead 已裁定改列为 numeric(18,10)）', () => {
  // glm-4-flashx ¥0.1/M 的 1 token = 0.0000001，需要 7 位小数。
  // 旧列 numeric(12,6) 会把它四舍五入成 0.000000 —— 因为 0 不是 NULL，
  // `(cost_cny is not null) = priced` 依然成立、DB 不报错，但这条调用看起来免费。
  const tracker = createUsageTracker({ now: () => new Date('2026-12-04T00:00:00Z') });
  const recorded = tracker.record(
    entry({ model: 'glm-4-flashx-250414', promptTokens: 1, completionTokens: 0 })
  );
  return recorded.then(e => {
    assert.equal(e.costCny, 0.0000001, '8 位小数精度必须保留');
    assert.equal(e.priced, true);
    const row = toLedgerRow(e);
    assert.equal(row.p_cost_cny, 0.0000001);
    assert.deepEqual(assertLedgerInvariants(row), [], '小成本行必须零违规');
  });
});

test('the vocabularies match what p3_admin declares', () => {
  // db-auth 的 check 约束取值表（supabase/p3_admin/001_admin.sql）
  assert.deepEqual([...ERROR_KINDS].sort(), [
    'budget_exceeded',
    'client_error',
    'config',
    'invalid_response',
    'network',
    'rate_limited',
    'server_error',
    'timeout',
    'unknown_model',
  ]);
  assert.deepEqual([...ENDPOINT_VALUES], ['chat/completions', 'responses', 'embeddings']);
  assert.deepEqual([...USAGE_STATUSES], ['ok', 'error']);
});

test('a failed entry must carry a valid errorKind, and an ok entry must not', async () => {
  const tracker = createUsageTracker();
  await assert.rejects(
    () => tracker.record(entry({ status: 'error' })),
    /requires errorKind/
  );
  await assert.rejects(
    () => tracker.record(entry({ status: 'error', errorKind: 'unknown' })),
    /Invalid errorKind "unknown"/
  );
  await assert.rejects(
    () => tracker.record(entry({ status: 'ok', errorKind: 'timeout' })),
    /must not carry errorKind/
  );
  await assert.rejects(
    () => tracker.record(entry({ endpoint: 'v1/chat' })),
    /Invalid endpoint/
  );
  // 合法值照常通过
  const ok = await tracker.record(entry({ status: 'error', errorKind: 'timeout' }));
  assert.equal(ok.errorKind, 'timeout');
});

// ---------------------------------------------------------------------------
// 第二道熔断：未计价调用数（cost_cny === null）
//
// 为什么需要：成本熔断只累加 cost_cny 非 null 的调用。未核价模型（DeepSeek / 本地
// 模型在登记价格前）与全部失败调用的 cost_cny 都是 null —— 它们完全不计入成本，
// 于是未核价模型可以**无限调用而永不触发成本熔断**，也就是「花的钱最多、偏偏一分
// 没记账」。
//
// 两个错误解法都已被排除：把 null 当 0 计入 → 失败调用伪装成免费、污染成本统计；
// 让未核价模型直接报错 → 堵死 per-purpose provider 路由。正确解法是独立计数维度。
// ---------------------------------------------------------------------------

/** 未核价模型的一次成功调用（cost_cny 必然是 null）。 */
function unpricedEntry(overrides = {}) {
  return entry({ model: 'some-unregistered-model', promptTokens: 1000, completionTokens: 1000, ...overrides });
}

test('未设 budgetMaxUnpricedCalls 时不因未计价调用熔断（保持既有行为）', async () => {
  const tracker = createUsageTracker({ budgetCny: 100, budgetMaxUnpricedCalls: null });

  for (let i = 0; i < 50; i += 1) {
    await tracker.record(unpricedEntry());
  }
  // 也有失败调用（cost_cny 同样是 null）
  for (let i = 0; i < 50; i += 1) {
    await tracker.record(entry({ status: 'error', errorKind: 'timeout' }));
  }

  assert.equal(tracker.unpricedCalls(), 100);
  assert.equal(tracker.overBudgetReason(), null, '默认不限制时永不因未计价调用熔断');
  assert.equal(tracker.isOverBudget(), false);
  assert.equal(tracker.remainingUnpricedCalls(), null);

  const summary = tracker.summary();
  assert.equal(summary.overBudget, false);
  assert.equal(summary.overBudgetReason, null);
  assert.equal(summary.unpricedCalls, 100);
  assert.equal(summary.budgetMaxUnpricedCalls, null);
});

test('未计价调用数达到上限即熔断，且原因明确是 unpriced_calls 而非 cost', async () => {
  const tracker = createUsageTracker({ budgetCny: 100, budgetMaxUnpricedCalls: 3 });

  assert.equal(tracker.overBudgetReason(), null);
  assert.equal(tracker.remainingUnpricedCalls(), 3);

  await tracker.record(unpricedEntry());
  await tracker.record(unpricedEntry());
  assert.equal(tracker.unpricedCalls(), 2);
  assert.equal(tracker.overBudgetReason(), null, '2 < 3，不熔断');
  assert.equal(tracker.remainingUnpricedCalls(), 1);

  await tracker.record(unpricedEntry());
  assert.equal(tracker.unpricedCalls(), 3);
  assert.equal(tracker.overBudgetReason(), 'unpriced_calls');
  assert.equal(tracker.isOverBudget(), true);
  assert.equal(tracker.remainingUnpricedCalls(), 0);

  // 成本远低于预算 —— 证明熔断确实不是成本触发的
  assert.equal(tracker.totalCostCny(), 0);
  const summary = tracker.summary();
  assert.equal(summary.overBudget, true);
  assert.equal(summary.overBudgetReason, 'unpriced_calls');
  assert.equal(summary.unpricedCalls, 3);
  assert.equal(summary.budgetMaxUnpricedCalls, 3);
});

test('未计价计数覆盖两类来源：未核价模型与失败调用', async () => {
  const tracker = createUsageTracker({ budgetMaxUnpricedCalls: 100 });

  await tracker.record(unpricedEntry()); // 未核价模型，成功
  await tracker.record(entry({ status: 'error', errorKind: 'server_error' })); // 失败调用
  await tracker.record(entry({ model: 'glm-4-plus', promptTokens: 1000 })); // 已核价

  assert.equal(tracker.unpricedCalls(), 2);
  const summary = tracker.summary();
  assert.equal(summary.unpricedOkCalls, 1, '未核价模型的成功调用');
  assert.equal(summary.unpricedErrorCalls, 1, '失败调用');
  // 分桶口径与熔断一致：cost_cny 为 null 的全部调用
  assert.equal(summary.byModel['some-unregistered-model'].unpricedCalls, 1);
  assert.equal(summary.byModel['glm-4-flash-250414'].unpricedCalls, 1);
  assert.equal(summary.byModel['glm-4-plus'].unpricedCalls, 0);
});

test('两个熔断条件互不干扰：成本超限与未计价超限各自独立触发', async () => {
  // 只设成本上限：未计价调用再多也不熔断
  const costOnly = createUsageTracker({ budgetCny: 0.01, budgetMaxUnpricedCalls: null });
  for (let i = 0; i < 20; i += 1) await costOnly.record(unpricedEntry());
  assert.equal(costOnly.overBudgetReason(), null, '未设未计价上限时，未计价调用不触发熔断');
  await costOnly.record(entry({ model: 'glm-4-plus', promptTokens: 2000 }));
  assert.equal(costOnly.overBudgetReason(), 'cost', '成本到上限后由成本条件触发');

  // 只设未计价上限：成本花光也不熔断
  const unpricedOnly = createUsageTracker({ budgetCny: null, budgetMaxUnpricedCalls: 2 });
  await unpricedOnly.record(entry({ model: 'glm-4-plus', promptTokens: 1_000_000 }));
  assert.equal(unpricedOnly.totalCostCny() > 0, true);
  assert.equal(unpricedOnly.overBudgetReason(), null, '未设成本上限时，成本不触发熔断');
  await unpricedOnly.record(unpricedEntry());
  await unpricedOnly.record(unpricedEntry());
  assert.equal(unpricedOnly.overBudgetReason(), 'unpriced_calls');

  // 两个都设：任一成立即熔断（成本已超但未计价未超 → 仍熔断）
  const both = createUsageTracker({ budgetCny: 0.01, budgetMaxUnpricedCalls: 10 });
  await both.record(entry({ model: 'glm-4-plus', promptTokens: 2000 }));
  assert.equal(both.unpricedCalls(), 0);
  assert.equal(both.overBudgetReason(), 'cost', '成本条件先成立');
  await both.record(unpricedEntry());
  assert.equal(both.overBudgetReason(), 'cost', '成本条件仍然成立，未计价未超限');
});

test('budgetMaxUnpricedCalls 的非法值被拒绝', () => {
  assert.throws(
    () => createUsageTracker({ budgetMaxUnpricedCalls: -1 }),
    /budgetMaxUnpricedCalls must be null or a non-negative integer/
  );
  assert.throws(
    () => createUsageTracker({ budgetMaxUnpricedCalls: 1.5 }),
    /budgetMaxUnpricedCalls must be null or a non-negative integer/
  );
  assert.throws(
    () => createUsageTracker({ budgetMaxUnpricedCalls: 'lots' }),
    /budgetMaxUnpricedCalls must be null or a non-negative integer/
  );
  // 0 是合法值：一次未计价调用都不允许
  const zero = createUsageTracker({ budgetMaxUnpricedCalls: 0 });
  assert.equal(zero.overBudgetReason(), 'unpriced_calls');
});
