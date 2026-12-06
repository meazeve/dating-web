'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildVerdict, sanitizeText, GROUP_FALLBACK } = require('../verdict.cjs');
const { CRITERION_RESULT, REASON_CARD_BANNED_WORDS } = require('../constants.cjs');

function criteria(overrides = []) {
  const base = [
    { id: 'C02', type: 'gate', weight: 3, group: '关系期待', result: 'pass' },
    { id: 'C04', type: 'gate', weight: 3, group: '婚姻/孩子', result: 'pass' },
    { id: 'C09', type: 'preference', weight: 2, group: '作息', result: 'pass' },
    { id: 'C11', type: 'preference', weight: 1, group: '兴趣', result: 'unknown' }
  ];
  for (const patch of overrides) {
    const target = base.find(item => item.id === patch.id);
    if (target) Object.assign(target, patch);
  }
  return base;
}

test('理由卡 3~5 条，且恰好一条不确定性', () => {
  const verdict = buildVerdict({
    criteria: criteria(),
    willingness: { a: 0.8, b: 0.6 },
    commonGrounds: ['都喜欢周末爬山', '作息都偏早'],
    uncertainty: '对方对异地接受度还没聊透'
  });
  assert.ok(verdict.reasons.length >= 3 && verdict.reasons.length <= 5, String(verdict.reasons.length));
  assert.equal(verdict.reasons.filter(item => item.kind === 'uncertainty').length, 1);
  assert.ok(verdict.reasons.some(item => item.kind === 'common'));
  assert.ok(verdict.reasons.some(item => item.kind === 'criterion'));
  assert.equal(verdict.uncertainty, '对方对异地接受度还没聊透');
  assert.ok(verdict.score > 0 && verdict.score <= 1);
  assert.equal(verdict.criteria.find(item => item.id === 'C11').result, 'unknown');
  assert.equal(verdict.insufficientInfo, false);
});

test('unknown 不给分：把 pass 改成 unknown，分数必须下降', () => {
  const full = buildVerdict({ criteria: criteria(), willingness: { a: 1, b: 1 } });
  const degraded = buildVerdict({ criteria: criteria([{ id: 'C09', result: 'unknown' }]), willingness: { a: 1, b: 1 } });
  assert.ok(degraded.score < full.score, `${degraded.score} !< ${full.score}`);
  assert.equal(degraded.breakdown.weightedPass, full.breakdown.weightedPass - 2);
});

test('gate 类 fail 直接 0 分；preference fail 只扣分', () => {
  const gateFail = buildVerdict({ criteria: criteria([{ id: 'C04', result: 'fail' }]), willingness: { a: 1, b: 1 } });
  assert.equal(gateFail.score, 0);
  assert.equal(gateFail.breakdown.gateFailed, true);

  const prefFail = buildVerdict({ criteria: criteria([{ id: 'C09', result: 'fail' }]), willingness: { a: 1, b: 1 } });
  assert.ok(prefFail.score > 0);
  assert.ok(prefFail.score < buildVerdict({ criteria: criteria(), willingness: { a: 1, b: 1 } }).score);
});

test('全员 unknown 或 ≥3 条 unknown → insufficientInfo=true', () => {
  const many = buildVerdict({
    criteria: criteria([{ id: 'C02', result: 'unknown' }, { id: 'C04', result: 'unknown' }]),
    willingness: { a: null, b: null }
  });
  assert.equal(many.insufficientInfo, true);
  assert.equal(many.breakdown.unknownCount, 3);
  assert.ok(many.score < 0.25, String(many.score));
  assert.ok(many.reasons.length >= 3);
  assert.ok(/\d/.test(many.breakdown.formula));
});

test('意愿度按平均折算：0 意愿只保留一半权重', () => {
  const high = buildVerdict({ criteria: criteria(), willingness: { a: 1, b: 1 } });
  const zero = buildVerdict({ criteria: criteria(), willingness: { a: 0, b: 0 } });
  assert.ok(Math.abs(zero.score - high.score * 0.5) < 1e-9);
  assert.equal(zero.breakdown.willingnessFactor, 0.5);
});

test('文学化夸张的候选文本整条作废，改用可追溯模板', () => {
  for (const word of REASON_CARD_BANNED_WORDS.slice(0, 3)) {
    const verdict = buildVerdict({
      criteria: criteria(),
      willingness: { a: 0.5, b: 0.5 },
      uncertainty: `你们${word}，一定合适`
    });
    const texts = verdict.reasons.map(item => item.text).join('|');
    assert.ok(!texts.includes(word), texts);
    assert.ok(verdict.reasons.length >= 3);
    assert.ok(verdict.reasons.some(item => item.kind === 'uncertainty'));
  }
});

test('敏感字段不外泄：出生年月 / 性别 / 生日被剥离', () => {
  const verdict = buildVerdict({
    criteria: criteria(),
    willingness: { a: 0.5, b: 0.5 },
    commonGrounds: ['出生日期 1993-04-11 接近', '性别：男 也能接受'],
    summary: '生日：1990-01-01 的差异不影响'
  });
  const serialized = JSON.stringify({ reasons: verdict.reasons, summary: verdict.summary, risks: verdict.risks });
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(serialized), serialized);
  assert.ok(!/性别[:：]/.test(serialized), serialized);
  assert.ok(!/生日[:：]/.test(serialized), serialized);
});

test('sanitizeText：空/纯黑名单返回 null，超长截断', () => {
  assert.equal(sanitizeText('   ', 10), null);
  assert.equal(sanitizeText('天生一对', 10), null);
  assert.equal(sanitizeText('a'.repeat(100), 12).length, 12);
  assert.equal(sanitizeText(GROUP_FALLBACK.pass('作息'), 60), GROUP_FALLBACK.pass('作息'));
});

test('criteria 为空时不崩，分数 0 且仍给 3 条可追溯理由', () => {
  const verdict = buildVerdict({ criteria: [], willingness: { a: 0.5, b: 0.5 } });
  assert.equal(verdict.score, 0);
  assert.equal(verdict.insufficientInfo, false);
  assert.ok(verdict.reasons.length >= 3);
  assert.ok(verdict.reasons.every(item => item.text.length > 0));
});

test('结论三选一：LLM 给了合法值就采纳，conditions 原样保留', () => {
  const verdict = buildVerdict({
    criteria: [
      { id: 'C01', type: 'gate', weight: 3, result: 'pass' },
      { id: 'C04', type: 'resolvable', weight: 2, result: 'unknown' }
    ],
    willingness: { a: 0.8, b: 0.7 },
    recommendation: 'conditional',
    conditions: ['把孩子的事聊出明确说法', '把异地怎么安排聊出计划']
  });
  assert.equal(verdict.recommendation, 'conditional');
  assert.deepEqual([...verdict.conditions], ['把孩子的事聊出明确说法', '把异地怎么安排聊出计划']);
});

test('结论三选一：没给 recommendation 时按证据推（gate fail → pass）', () => {
  const verdict = buildVerdict({
    criteria: [
      { id: 'C01', type: 'gate', weight: 3, result: 'fail' },
      { id: 'C04', type: 'resolvable', weight: 2, result: 'pass' }
    ],
    willingness: { a: 0.5, b: 0.5 }
  });
  assert.equal(verdict.recommendation, 'pass');
  assert.deepEqual([...verdict.conditions], []);
});

test('结论三选一：unknown 多 → conditional，且自动补一条用 group/question 的条件', () => {
  const verdict = buildVerdict({
    criteria: [
      { id: 'C01', type: 'gate', weight: 3, group: '底线', question: '是否希望要孩子', result: 'unknown' },
      { id: 'C04', type: 'resolvable', weight: 2, result: 'unknown' },
      { id: 'C09', type: 'permanent', weight: 1, result: 'unknown' }
    ],
    willingness: { a: 0.5, b: 0.5 }
  });
  assert.equal(verdict.recommendation, 'conditional');
  assert.equal(verdict.conditions.length, 1);
  assert.ok(verdict.conditions[0].includes('底线'), verdict.conditions[0]);
  assert.ok(!/C\d/.test(verdict.conditions[0]), '条件里不许出现字段 id');
});

test('结论三选一：LLM 给 invest 但证据不足（unknown≥3）→ 降级 conditional', () => {
  const verdict = buildVerdict({
    criteria: [
      { id: 'C01', type: 'gate', weight: 3, result: 'unknown' },
      { id: 'C04', type: 'resolvable', weight: 2, result: 'unknown' },
      { id: 'C09', type: 'permanent', weight: 1, result: 'unknown' },
      { id: 'C12', type: 'resolvable', weight: 2, result: 'pass' }
    ],
    willingness: { a: 0.9, b: 0.9 },
    recommendation: 'invest',
    conditions: []
  });
  assert.equal(verdict.recommendation, 'conditional');
  assert.ok(verdict.conditions.length >= 1);
});

test('结论三选一：非法值忽略，走确定性推断', () => {
  const verdict = buildVerdict({
    criteria: [{ id: 'C01', type: 'gate', weight: 3, result: 'pass' }],
    willingness: { a: 0.9, b: 0.9 },
    recommendation: 'maybe',
    conditions: ['x']
  });
  assert.equal(verdict.recommendation, 'invest');
  assert.deepEqual([...verdict.conditions], []);
});
