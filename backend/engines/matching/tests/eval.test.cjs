'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildEvalPairs } = require('../fixtures/eval_50.cjs');
const { runEvaluation } = require('../eval.cjs');

const { pairs, meta } = buildEvalPairs();

test('评测集：50 对合成标注，10 个 anchor × 5 候选，含 5 条噪声标签', () => {
  assert.equal(pairs.length, 50);
  assert.equal(meta.pairCount, 50);
  assert.equal(meta.anchorCount, 10);
  assert.equal(meta.noisyLabels, 5);
  assert.ok(meta.positives > 0 && meta.positives < 50);
});

test('precision@3 达到阈值（≥0.80；注入 5 条噪声后理论上限 ≈0.833）', () => {
  const result = runEvaluation({ pairs });
  assert.equal(result.slots, 30); // 10 个 anchor × top3
  assert.ok(result.precisionAt3 >= 0.8, `precision@3=${result.precisionAt3}`);
  assert.ok(result.precisionAt3 <= 0.8334, `precision@3=${result.precisionAt3}`);
});

test('同对 3 次重算完全一致（一致率 = 1）', () => {
  const result = runEvaluation({ pairs });
  assert.equal(result.consistency, 1);
  assert.deepEqual(result.unstablePairs, []);
});

test('评测里的候选过滤有效：城市不符的负例不会进入 top-3', () => {
  const result = runEvaluation({ pairs });
  for (const anchor of result.perAnchor) {
    // 每个 anchor 有 1 个城市不符的候选被 L0 排除
    assert.equal(anchor.gatedOut >= 1, true);
    assert.ok(!anchor.ranked.some(id => id.endsWith('-3')), `city mismatch leaked: ${anchor.ranked.join(',')}`);
  }
});
