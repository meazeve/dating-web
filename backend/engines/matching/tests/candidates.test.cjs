'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { toProfile } = require('../profile.cjs');
const { rankCandidates, candidateK } = require('../candidates.cjs');
const { makeProfile } = require('../testing/fake-repositories.cjs');

const NOW = new Date('2026-12-05T00:00:00Z');

function P(overrides) {
  return toProfile(makeProfile(overrides), { now: NOW });
}

function female(id, overrides = {}) {
  return P({ userId: id, fields: { gender: 'female', gender_preference: ['male'], city: '上海' }, tags: ['爬山', '咖啡'], ...overrides });
}

function male(id, overrides = {}) {
  return P({
    userId: id,
    fields: { gender: 'male', gender_preference: ['female'], city: '上海', relationship_status: ['long_term'] },
    tags: ['爬山', '咖啡'],
    ...overrides
  });
}

test('top-K 夹在 3~8 之间', () => {
  assert.equal(candidateK({}), 5);
  assert.equal(candidateK({ 'matching.candidate_k': 1 }), 3);
  assert.equal(candidateK({ 'matching.candidate_k': 20 }), 8);
  assert.equal(candidateK({ get: key => (key === 'matching.candidate_k' ? 6 : undefined) }), 6);
});

test('候选生成：排除自己、拉黑、已有 match，且只保留门控通过的', () => {
  const user = male('m1');
  const pool = [
    female('f1'),
    female('f2'),
    female('f3'),
    female('f4', { fields: { gender: 'female', gender_preference: ['female'], city: '上海' } }), // 取向不通
    female('f5', { fields: { gender: 'female', gender_preference: ['male'], city: '北京' } }), // 异地
    male('m2') // 同性且双方偏好都不含 male
  ];
  const result = rankCandidates({
    profile: user,
    pool,
    k: 8,
    isBlocked: (a, b) => (a === 'm1' && b === 'f2'),
    hasExistingMatch: (a, b) => (a === 'm1' && b === 'f3')
  });
  const ids = result.map(item => item.userId);
  assert.deepEqual(ids, ['f1']);
  assert.ok(!ids.includes('m1'));
  assert.ok(!ids.includes('f2'));
  assert.ok(!ids.includes('f3'));
  assert.ok(!ids.includes('f5'));
  assert.ok(!ids.includes('m2'));
  assert.ok(ids.includes('f1'));
});

test('候选按分数降序、同分按 userId 升序（确定性）', () => {
  const user = male('m1');
  const pool = ['f3', 'f1', 'f2'].map(id => female(id));
  const first = rankCandidates({ profile: user, pool, k: 5 });
  const second = rankCandidates({ profile: user, pool: pool.slice().reverse(), k: 5 });
  assert.deepEqual(first.map(item => item.userId), second.map(item => item.userId));
  for (let i = 1; i < first.length; i += 1) {
    assert.ok(first[i - 1].score >= first[i].score);
  }
});

test('候选数量不超过 k，且每个候选带可审计结果', () => {
  const user = male('m1');
  const pool = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'].map(id => female(id));
  const result = rankCandidates({ profile: user, pool, k: 3 });
  assert.equal(result.length, 3);
  for (const item of result) {
    assert.ok(item.score > 0);
    assert.ok(item.result.reasons.length >= 3);
    assert.equal(item.result.eligible, true);
  }
});
