'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const kb = require('../kb.cjs');
const { buildPlan, validatePlan, applyPlanSuggestion, planRounds, selectCriteria, alreadyAnswered, isDialogueProbe } = require('../plan.cjs');
const { toProfile } = require('../../matching/profile.cjs');
const { makeProfile } = require('../../matching/testing/fake-repositories.cjs');

const NOW = new Date('2026-12-07T00:00:00Z');

function P(overrides) {
  return toProfile(makeProfile(overrides), { now: NOW });
}

const A = P({ userId: 'a', fields: { gender: 'female', gender_preference: ['male'], city: '上海', wants_kids: 'yes' }, tags: ['爬山'] });
const B = P({ userId: 'b', fields: { gender: 'male', gender_preference: ['female'], city: '上海', wants_kids: 'yes' }, tags: ['爬山', '咖啡'] });

test('知识库：32 条判据、26 个话题，ID 全部合法', () => {
  const meta = kb.meta();
  assert.equal(meta.criteriaCount, 32);
  assert.equal(meta.topicCount, 26);
  for (const criterion of kb.listCriteria()) assert.match(criterion.id, /^C\d{2}$/);
  for (const topic of kb.listTopics()) assert.match(topic.id, /^T\d{2}$/);
  assert.equal(kb.getCriterion('C99'), null);
});

test('plan：每方 3~5 条，全部来自 kb，不含自造 ID', () => {
  const plan = buildPlan({ a: A, b: B });
  const validation = validatePlan(plan);
  assert.deepEqual(validation.errors, []);
  assert.ok(plan.criteria.length >= 3 && plan.criteria.length <= 5);
  for (const item of plan.criteria) assert.ok(kb.hasCriterion(item.id));
  assert.equal(plan.sides.a.criteria.length, plan.sides.b.criteria.length);
  assert.equal(plan.sides.a.criteria[0].result, null); // 未判 = 不通过，不默认 pass
  assert.ok(plan.promptVersions['dialogue.agent_turn']);
  assert.equal(plan.kb.criteria, kb.meta().criteriaVersion);
});

test('plan：结构化字段已经能回答的判据不重复问（婚育已由 L0 硬门处理）', () => {
  const chosen = selectCriteria({ a: A, b: B });
  assert.ok(!chosen.some(item => item.id === 'C01'));
});

test('plan：3~5 轮，X 只插一次且在 2~3 轮，R 只在 V 覆盖≥3 后出现', () => {
  for (let max = 3; max <= 5; max += 1) {
    const rounds = planRounds(max, 1);
    assert.equal(rounds.length, max);
    assert.equal(rounds[0].round, 1);
    const topics = rounds.map(item => kb.getTopic(item.topicId)).filter(Boolean);
    const stages = topics.map(item => item.stage);
    assert.equal(stages.filter(stage => stage === 'X').length <= 1, true);
    if (stages.includes('X')) {
      const xIndex = stages.indexOf('X');
      assert.ok(xIndex >= 1 && xIndex <= 2);
    }
    if (stages.includes('R')) {
      const rIndex = stages.indexOf('R');
      assert.ok(stages.slice(0, rIndex).filter(stage => stage === 'V').length >= 3);
    }
    // 前两轮不使用 sensitive=2 的话题
    for (const topic of topics.slice(0, 2)) assert.ok(Number(topic.sensitive) <= 1);
  }
});

test('plan 校验：自造 ID / 条数越界 / 非法结果都会被抓出来', () => {
  const plan = buildPlan({ a: A, b: B });
  const tampered = {
    ...plan,
    criteria: [{ id: 'C99', type: 'gate', weight: 1, result: null }]
  };
  const bad = validatePlan(tampered);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some(item => item.includes('unknown criterion id')));

  const invalidResult = validatePlan({
    ...plan,
    criteria: plan.criteria.map(item => ({ ...item, result: 'maybe' }))
  });
  assert.equal(invalidResult.ok, false);
});

test('plan 建议：LLM 给的 ID 不在 kb 内时原样退回', () => {
  const plan = buildPlan({ a: A, b: B });
  const unchanged = applyPlanSuggestion(plan, ['C99', 'C98', 'C97']);
  assert.deepEqual(unchanged.criteria.map(item => item.id), plan.criteria.map(item => item.id));

  const changed = applyPlanSuggestion(plan, ['C02', 'C04', 'C09']);
  assert.deepEqual(changed.criteria.map(item => item.id), ['C02', 'C04', 'C09']);
  assert.equal(changed.sides.a.criteria.length, 3);
  assert.equal(validatePlan(changed).ok, true);
});

test('后台核验类判据（不做对话探测/不直接问/由 L0 计算）永不进对话计划', () => {
  for (const id of ['C05', 'C08', 'C20']) {
    assert.equal(isDialogueProbe(kb.getCriterion(id)), false, id);
  }
  const chosen = selectCriteria({ a: A, b: B });
  assert.ok(!chosen.some(item => ['C05', 'C08', 'C20'].includes(item.id)));

  // LLM 想把这些塞回来也不行：直接过滤，剩下不足 3 条就整体放弃建议。
  const plan = buildPlan({ a: A, b: B });
  const rejected = applyPlanSuggestion(plan, ['C05', 'C08', 'C20'], { a: A, b: B });
  assert.deepEqual(rejected.criteria.map(item => item.id), plan.criteria.map(item => item.id));

  const mixed = applyPlanSuggestion(plan, ['C02', 'C05', 'C09'], { a: A, b: B });
  assert.deepEqual(mixed.criteria.map(item => item.id), plan.criteria.map(item => item.id));
});

test('plan：双方都是「还没想好」的婚育不算缺口，不再占对话轮次', () => {
  const undecidedA = P({ userId: 'a', fields: { gender: 'female', gender_preference: ['male'], city: '上海', wants_kids: 'undecided' } });
  const undecidedB = P({ userId: 'b', fields: { gender: 'male', gender_preference: ['female'], city: '上海', wants_kids: 'undecided' } });
  assert.equal(alreadyAnswered(kb.getCriterion('C01'), undecidedA, undecidedB), true);
  const chosen = selectCriteria({ a: undecidedA, b: undecidedB });
  assert.ok(!chosen.some(item => item.id === 'C01'));
});
