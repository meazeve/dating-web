'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MODELS,
  DEPRECATED_MODEL_IDS,
  PURPOSES,
  PURPOSE_KIND,
  isRegistered,
  isDeprecated,
  unknownModelHint,
  getModel,
  estimateCostCny,
  estimateCostBreakdown,
  routeEnvName,
} = require('./models.cjs');

test('zhipu registry prices still match the verified single-price table (regression)', () => {
  const expected = {
    'glm-4-flash-250414': { price: 0, context: 128 * 1024, maxOutput: 16 * 1024 },
    'glm-4-flashx-250414': { price: 0.1, context: 128 * 1024, maxOutput: 16 * 1024 },
    'glm-4-air-250414': { price: 0.5, context: 128 * 1024, maxOutput: 16 * 1024 },
    'glm-4-airx': { price: 10, context: 8 * 1024, maxOutput: 4 * 1024 },
    'glm-4-plus': { price: 5, context: 128 * 1024, maxOutput: 4 * 1024 },
    'embedding-3': { price: 0.5, context: 8192, maxOutput: null },
  };
  for (const [id, want] of Object.entries(expected)) {
    const spec = MODELS[id];
    assert.equal(spec.id, id);
    assert.equal(spec.provider, 'zhipu', `${id} provider`);
    assert.equal(spec.pricing.type, 'flat', `${id} must stay flat-priced`);
    assert.equal(spec.pricing.cnyPerMillionTokens, want.price, `${id} price`);
    // 向后兼容字段必须与 pricing 一致
    assert.equal(spec.priceCnyPerMillionTokens, want.price, `${id} legacy price field`);
    assert.equal(spec.contextTokens, want.context, `${id} context`);
    assert.equal(spec.maxOutputTokens, want.maxOutput, `${id} maxOutput`);
    assert.ok(spec.priceVerifiedAt, `${id} must record when the price was verified`);
  }

  assert.equal(MODELS['embedding-3'].kind, 'embedding');
  assert.equal(MODELS['embedding-3'].dimensions, 2048);
  assert.equal(MODELS['glm-4-flash-250414'].tier, 'free');
});

test('deepseek models are registered with peak, cache-miss split pricing', () => {
  assert.deepEqual(Object.keys(MODELS).sort(), [
    'Qwen3.8-Flash-Next',
    'deepseek-flash',
    'deepseek-v3.2',
    'deepseek-v4-flash',
    'deepseek-v4-pro',
    'deepseek-v4.1-flash',
    'embedding-3',
    'glm-4-air-250414',
    'glm-4-airx',
    'glm-4-flash-250414',
    'glm-4-flashx-250414',
    'glm-4-plus',
    'glm-5',
    'glm-5.2',
    'glm-5.3-flash',
    'gpt-6.1-sol',
    // 腾讯 TokenHub
    'hunyuan-role-latest',
    'hy-role',
    'hy3',
    'minimax-m2.7',
    // 千问（百炼）
    'qwen3.7-plus',
    'qwen3.7-text-embedding',
    'qwen3.8-flash',
    'qwen4-max',
    'text-embedding-v4',
  ]);

  const flash = MODELS['deepseek-flash'];
  assert.equal(flash.provider, 'deepseek');
  assert.equal(flash.kind, 'chat');
  assert.equal(flash.contextTokens, 1_000_000);
  assert.equal(flash.maxOutputTokens, 384_000);
  assert.equal(flash.concurrencyLimit, 2500);
  assert.equal(flash.priceCnyPerMillionTokens, null, 'split models have no single price');
  assert.equal(flash.pricing.type, 'split');
  assert.equal(flash.pricing.basis, 'peak');
  // 高峰价：输入(未命中) ¥2 / 输出 ¥8 / 输入(命中) ¥0.04
  assert.equal(flash.pricing.inputCnyPerMillionTokens, 2);
  assert.equal(flash.pricing.outputCnyPerMillionTokens, 8);
  assert.equal(flash.pricing.cachedInputCnyPerMillionTokens, 0.04);
  // 空闲价是高峰的一半，仅供人工参考
  assert.deepEqual(flash.pricing.offPeakReference, { cachedInput: 0.02, input: 1, output: 4 });

  const pro = MODELS['deepseek-v4-pro'];
  assert.equal(pro.provider, 'deepseek');
  assert.equal(pro.concurrencyLimit, 500);
  assert.equal(pro.pricing.inputCnyPerMillionTokens, 9);
  assert.equal(pro.pricing.outputCnyPerMillionTokens, 27);
  assert.equal(pro.pricing.cachedInputCnyPerMillionTokens, 0.3);
  assert.deepEqual(pro.pricing.offPeakReference, { cachedInput: 0.15, input: 4.5, output: 13.5 });

  for (const spec of [flash, pro]) {
    assert.equal(spec.priceVerifiedAt, '2026-12-04');
    assert.match(spec.note, /高峰/);
  }
});

test('deprecated deepseek ids are rejected with a pointer to the replacement', () => {
  for (const [old, replacement] of Object.entries(DEPRECATED_MODEL_IDS)) {
    assert.equal(isRegistered(old), false, `${old} must not be registered`);
    assert.equal(isDeprecated(old), true);
    assert.match(unknownModelHint(old), new RegExp(`Use "${replacement}"`));
    assert.throws(() => getModel(old), new RegExp(`Use "${replacement}"`));
  }
  assert.equal(isDeprecated('deepseek-flash'), false);
  assert.equal(unknownModelHint('deepseek-flash'), '');
});

test('purposes and their endpoint kinds are complete', () => {
  // dialogue_judge / dialogue_express：双分身对话拆两次调用后的两个独立档位。
  assert.deepEqual(
    [...PURPOSES].sort(),
    ['dialogue', 'dialogue_express', 'dialogue_judge', 'embedding', 'extract', 'reason_card']
  );
  assert.equal(PURPOSE_KIND.embedding, 'embedding');
  assert.equal(PURPOSE_KIND.extract, 'chat');
  assert.equal(PURPOSE_KIND.dialogue, 'chat');
  assert.equal(PURPOSE_KIND.dialogue_judge, 'chat');
  assert.equal(PURPOSE_KIND.dialogue_express, 'chat');
  assert.equal(PURPOSE_KIND.reason_card, 'chat');
  assert.equal(routeEnvName('reason_card'), 'LLM_MODEL_REASON_CARD');
  // 新档位的 env 覆盖名必须是 LLM_MODEL_<PURPOSE 大写>（后台按用途单独覆盖模型）。
  assert.equal(routeEnvName('dialogue_judge'), 'LLM_MODEL_DIALOGUE_JUDGE');
  assert.equal(routeEnvName('dialogue_express'), 'LLM_MODEL_DIALOGUE_EXPRESS');
});

test('unknown model id is rejected', () => {
  assert.equal(isRegistered('glm-4-flash-250414'), true);
  assert.equal(isRegistered('glm-4-flash'), false);
  assert.equal(isRegistered('__proto__'), false);
  assert.equal(isRegistered(undefined), false);
  assert.throws(() => getModel('gpt-4o'), /Unknown model id/);
});

test('cost estimation uses total tokens at the per-million-token price (zhipu flat regression)', () => {
  // 免费档：任何 token 数都是 0
  assert.equal(estimateCostCny('glm-4-flash-250414', 5000, 2000), 0);
  // 0.5 / 百万 token × 1,000,000 token = 0.5
  assert.equal(estimateCostCny('glm-4-air-250414', 600_000, 400_000), 0.5);
  // 10 / 百万 token × 12,345 token = 0.12345
  assert.equal(estimateCostCny('glm-4-airx', 10_000, 2_345), 0.12345);
  // 5 / 百万 token × 2,000 token = 0.01
  assert.equal(estimateCostCny('glm-4-plus', 1_500, 500), 0.01);
  // embedding 只有 prompt token
  assert.equal(estimateCostCny('embedding-3', 2_000_000, 0), 1);
  // 0.1 / 百万 token × 1 token = 0.0000001
  assert.equal(estimateCostCny('glm-4-flashx-250414', 1, 0), 0.0000001);

  const flat = estimateCostBreakdown('glm-4-air-250414', 600_000, 400_000);
  assert.equal(flat.type, 'flat');
  assert.equal(flat.basis, 'flat-single-price');
  assert.equal(flat.inputCny, 0.3);
  assert.equal(flat.outputCny, 0.2);
  assert.equal(flat.totalCny, 0.5);
});

test('deepseek split pricing charges input and output at their own peak rates', () => {
  // deepseek-flash 高峰：输入(未命中) ¥2/M，输出 ¥8/M
  // 1,000,000 输入 + 1,000,000 输出 = 2 + 8 = 10
  assert.equal(estimateCostCny('deepseek-flash', 1_000_000, 1_000_000), 10);
  // 纯输入 500,000 = 1
  assert.equal(estimateCostCny('deepseek-flash', 500_000, 0), 1);
  // 纯输出 500,000 = 4
  assert.equal(estimateCostCny('deepseek-flash', 0, 500_000), 4);
  // 10,000 输入 + 2,000 输出 = 0.02 + 0.016 = 0.036
  assert.equal(estimateCostCny('deepseek-flash', 10_000, 2_000), 0.036);

  // deepseek-v4-pro 高峰：输入(未命中) ¥9/M，输出 ¥27/M
  assert.equal(estimateCostCny('deepseek-v4-pro', 1_000_000, 1_000_000), 36);
  assert.equal(estimateCostCny('deepseek-v4-pro', 10_000, 2_000), 0.09 + 0.054);

  const split = estimateCostBreakdown('deepseek-flash', 1_000_000, 1_000_000);
  assert.equal(split.type, 'split');
  assert.equal(split.basis, 'peak-price-cache-miss');
  assert.equal(split.inputCny, 2);
  assert.equal(split.outputCny, 8);
  assert.equal(split.totalCny, 10);
});

test('deepseek is always priced at peak and never at the cache-hit or off-peak rate', () => {
  const spec = MODELS['deepseek-flash'];
  const prompt = 1_000_000;

  // 按缓存命中价算会便宜 50 倍 —— 必须不是这个数
  const cacheHitCost = (prompt / 1e6) * spec.pricing.cachedInputCnyPerMillionTokens;
  const offPeakCost = (prompt / 1e6) * spec.pricing.offPeakReference.input;
  const actual = estimateCostCny('deepseek-flash', prompt, 0);

  assert.equal(actual, 2, 'must use the peak cache-miss input price');
  assert.equal(actual, cacheHitCost * 50, 'must not use the cache-hit price');
  assert.equal(actual, offPeakCost * 2, 'must not use the off-peak price');

  // 计价函数不接收缓存命中 token 数：即使全部命中，cost 也不变
  assert.equal(estimateCostCny('deepseek-flash', prompt, 0), estimateCostCny('deepseek-flash', prompt, 0));
  // 空闲价恰好是高峰的一半（供人工对账时参考）
  assert.equal(spec.pricing.offPeakReference.input * 2, spec.pricing.inputCnyPerMillionTokens);
  assert.equal(spec.pricing.offPeakReference.output * 2, spec.pricing.outputCnyPerMillionTokens);
  assert.equal(
    spec.pricing.offPeakReference.cachedInput * 2,
    spec.pricing.cachedInputCnyPerMillionTokens
  );
});

test('cost estimation rejects garbage token counts and unknown models', () => {
  assert.throws(() => estimateCostCny('glm-4-air-250414', -1, 0), /Invalid token counts/);
  assert.throws(() => estimateCostCny('glm-4-air-250414', NaN, 0), /Invalid token counts/);
  assert.throws(() => estimateCostCny('deepseek-flash', Infinity, 0), /Invalid token counts/);
  assert.throws(() => estimateCostCny('not-a-model', 1, 1), /Unknown model id/);
});
