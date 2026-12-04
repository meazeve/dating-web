'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { toProfile } = require('../profile.cjs');
const { scorePair } = require('../pair-score.cjs');
const { scoreMatch } = require('../../../matching/score.cjs');
const { makeProfile } = require('../testing/fake-repositories.cjs');

const NOW = new Date('2026-12-05T00:00:00Z');

function P(overrides) {
  return toProfile(makeProfile(overrides), { now: NOW });
}

function pair(overridesA = {}, overridesB = {}) {
  return [
    P({
      userId: 'a',
      fields: { gender: 'female', gender_preference: ['male'], city: '上海' },
      tags: ['爬山', '咖啡'],
      ...overridesA
    }),
    P({
      userId: 'b',
      fields: { gender: 'male', gender_preference: ['female'], city: '上海' },
      tags: ['爬山', '咖啡'],
      ...overridesB
    })
  ];
}

test('分数直接来自 backend/matching/score.cjs 的几何平均', () => {
  const [a, b] = pair();
  const result = scorePair({ a, b });
  const expected = scoreMatch({ gates: ['pass', 'pass'], desires: [result.desires.a2b, result.desires.b2a] });
  assert.equal(result.eligible, true);
  assert.equal(result.score, expected.score);
  assert.ok(Math.abs(result.score - Math.sqrt(result.desires.a2b * result.desires.b2a)) < 1e-12);
});

test('几何平均：一方高热一方中性明显低于双方均衡', () => {
  const hot = Math.sqrt(0.95 * 0.5);
  const balanced = Math.sqrt(0.85 * 0.85);
  assert.ok(hot < balanced);
  assert.ok(Math.abs(hot - 0.6892) < 1e-3);
});

test('门控不过则 eligible=false 且 score=null（不返回「仅供参考」的分数）', () => {
  const [a, b] = pair({ fields: { gender: 'female', gender_preference: ['female'], city: '上海' } });
  const result = scorePair({ a, b });
  assert.equal(result.eligible, false);
  assert.equal(result.score, null);
  assert.equal(result.gates.a2b.status, 'fail');
  assert.ok(result.audit.gateFailures.length > 0);
});

test('unknown 门控不通过：置信度不足时整对不合格', () => {
  const [a, b] = pair({}, { confidence: { gender: 0.4 } });
  const result = scorePair({ a, b });
  assert.equal(result.eligible, false);
  assert.equal(result.score, null);
  assert.equal(result.gates.a2b.status, 'unknown');
});

test('理由 3~5 条、可追溯、不含高敏字段取值', () => {
  const [a, b] = pair();
  const result = scorePair({ a, b });
  assert.ok(result.reasons.length >= 3 && result.reasons.length <= 5);
  for (const reason of result.reasons) {
    assert.equal(typeof reason.text, 'string');
    assert.ok(reason.text.length > 0);
    assert.ok(!/birth|出生|gender|性别/.test(reason.text), reason.text);
    assert.ok(!reason.text.includes('1996-05-01'));
    assert.ok(!/很优秀|感觉挺合适|命中注定/.test(reason.text));
  }
  assert.ok(result.reasons.every(item => item.kind && item.evidence));
});

test('同输入 3 次输出完全一致', () => {
  const [a, b] = pair();
  const first = JSON.stringify(scorePair({ a, b }));
  for (let i = 0; i < 3; i += 1) {
    assert.equal(JSON.stringify(scorePair({ a, b })), first);
  }
});

test('userA < userB 恒定，pairKey 无序稳定', () => {
  const [a, b] = pair();
  const forward = scorePair({ a, b });
  const backward = scorePair({ a: b, b: a });
  assert.equal(forward.userA < forward.userB, true);
  assert.equal(forward.pairKey, backward.pairKey);
  // 方向性意愿互换后总分不变（几何平均对称）
  assert.ok(Math.abs(forward.score - backward.score) < 1e-12);
});
