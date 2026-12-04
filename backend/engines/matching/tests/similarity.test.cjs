'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { toProfile } = require('../profile.cjs');
const { confidenceWeight, similarity, desireFromSimilarity, tagSimilarity, kidsSimilarity } = require('../similarity.cjs');
const { makeProfile } = require('../testing/fake-repositories.cjs');

const NOW = new Date('2026-12-05T00:00:00Z');

function P(overrides) {
  return toProfile(makeProfile(overrides), { now: NOW });
}

test('置信权重 w(n)：单调、w(0)=0、答满 250 饱和到 1', () => {
  assert.equal(confidenceWeight(0), 0);
  const w3 = confidenceWeight(3);
  const w50 = confidenceWeight(50);
  const w250 = confidenceWeight(250);
  assert.ok(w3 > 0 && w3 < w50);
  assert.ok(w50 < w250);
  assert.ok(Math.abs(w250 - 1) < 1e-9);
  assert.ok(Math.abs(w3 - Math.log(Math.log(4) + 1) / Math.log(Math.log(251) + 1)) < 1e-12);
  assert.equal(confidenceWeight(-5), 0);
  assert.ok(confidenceWeight(1e6) <= 1);
});

test('标签 Jaccard 与婚育相似度的取值', () => {
  assert.equal(tagSimilarity(['a', 'b'], ['a', 'b']), 1);
  assert.equal(tagSimilarity(['a'], ['b']), 0);
  assert.equal(tagSimilarity(['a', 'b'], ['b', 'c']), 1 / 3);
  assert.equal(tagSimilarity([], ['b']), null);
  assert.equal(kidsSimilarity('yes', 'yes'), 1);
  assert.equal(kidsSimilarity('yes', 'no'), 0);
  assert.equal(kidsSimilarity('yes', 'maybe'), 0.6);
  assert.equal(kidsSimilarity(undefined, 'yes'), null);
});

test('相同画像相似度=1；缺数据的分项从分母剔除而不是按 0 计', () => {
  const a = P({ userId: 'a', tags: ['爬山', '咖啡'], fields: { city: '上海', education_level: 'master', occupation: '产品经理', wants_kids: 'yes', relationship_status: ['long_term'] } });
  const b = P({ userId: 'b', tags: ['爬山', '咖啡'], fields: { city: '上海', education_level: 'master', occupation: '产品经理', wants_kids: 'yes', relationship_status: ['long_term'] } });
  const full = similarity(a, b);
  assert.equal(full.score, 1);

  const sparse = P({ userId: 'c', tags: ['爬山'], fields: { city: '上海', education_level: undefined, occupation: undefined, wants_kids: 'yes', relationship_status: ['long_term'] } });
  const partial = similarity(a, sparse);
  assert.ok(partial.score > 0);
  const missingKeys = partial.contributions.filter(item => item.value === null).map(item => item.key);
  assert.ok(missingKeys.includes('education'));
  assert.ok(partial.coverage < full.coverage);
});

test('同等相似度下，资料少的用户意愿分明显更低（冷启动不虚高）', () => {
  const veteran = P({ userId: 'v', tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], answeredCount: 200 });
  const rookie = P({ userId: 'r', tags: [], answeredCount: 3 });
  const oldDesire = desireFromSimilarity(0.9, veteran);
  const newDesire = desireFromSimilarity(0.9, rookie);
  assert.ok(newDesire.desire < oldDesire.desire);
  assert.ok(oldDesire.desire > 0.8);
  assert.ok(newDesire.desire < 0.7);
  assert.ok(newDesire.desire < oldDesire.desire * 0.8);
  assert.ok(oldDesire.confidence > newDesire.confidence);
});

test('意愿分单调：相似度越高分越高，且始终落在 [0,1]', () => {
  const profile = P({ userId: 'p', tags: ['a'], answeredCount: 12 });
  let last = -1;
  for (const sim of [0, 0.25, 0.5, 0.75, 1]) {
    const desire = desireFromSimilarity(sim, profile).desire;
    assert.ok(desire >= 0 && desire <= 1);
    assert.ok(desire > last);
    last = desire;
  }
});

test('权重可配：改配置会改变排序用的分数（不写死）', () => {
  const a = P({ userId: 'a', tags: ['爬山'], fields: { city: '上海', relationship_status: ['casual'] } });
  const b = P({ userId: 'b', tags: ['潜水'], fields: { city: '上海', relationship_status: ['long_term'] } });
  const tagsHeavy = similarity(a, b, { 'matching.similarity_weights': { tags: 0.9, city: 0.02, relationship: 0.02, kids: 0.02, education: 0.01, occupation: 0.01, height: 0.01, age_band: 0.01 } });
  const relationshipHeavy = similarity(a, b, { 'matching.similarity_weights': { tags: 0.05, city: 0.05, relationship: 0.8, kids: 0.02, education: 0.02, occupation: 0.02, height: 0.02, age_band: 0.02 } });
  assert.notEqual(tagsHeavy.score, relationshipHeavy.score);
});

test('纯函数：同输入两次结果完全一致', () => {
  const a = P({ userId: 'a', tags: ['爬山', '咖啡'], answeredCount: 10 });
  const b = P({ userId: 'b', tags: ['咖啡', '读诗'], answeredCount: 8 });
  assert.deepEqual(similarity(a, b), similarity(a, b));
});
