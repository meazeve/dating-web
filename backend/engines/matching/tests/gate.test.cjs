'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { toProfile } = require('../profile.cjs');
const { evaluateDirection, checkAccountEligibility, banBlocksMatching } = require('../gate.cjs');
const { makeProfile } = require('../testing/fake-repositories.cjs');

const NOW = new Date('2026-12-05T00:00:00Z');

function P(overrides) {
  return toProfile(makeProfile(overrides), { now: NOW });
}

function codes(gate) {
  return gate.checks.map(item => item.code);
}

const OPTS = { strictGender: true, minConfidence: 0.8 };

test('双向性别取向：一方偏好不含对方性别即 fail，方向独立', () => {
  const a = P({ userId: 'a', fields: { gender: 'male', gender_preference: ['female'] } });
  const b = P({ userId: 'b', fields: { gender: 'male', gender_preference: ['female'] } });
  const a2b = evaluateDirection(a, b, OPTS);
  const b2a = evaluateDirection(b, a, OPTS);
  assert.equal(a2b.status, 'fail');
  assert.ok(codes(a2b).includes('gender_not_in_preference'));
  assert.equal(b2a.status, 'fail');

  const c = P({ userId: 'c', fields: { gender: 'female', gender_preference: ['male'] } });
  assert.equal(evaluateDirection(a, c, OPTS).status, 'pass');
  assert.equal(evaluateDirection(c, a, OPTS).status, 'pass');
});

test('双向性别取向：缺字段 / undisclosed / 低置信度一律 unknown，不默认通过', () => {
  const asker = P({ userId: 'asker', fields: { gender: 'female', gender_preference: ['male'] } });

  const missingGender = P({ userId: 'x1', fields: { gender: undefined } });
  assert.equal(evaluateDirection(asker, missingGender, OPTS).status, 'unknown');

  const undisclosed = P({ userId: 'x2', fields: { gender: 'undisclosed' } });
  assert.equal(evaluateDirection(asker, undisclosed, OPTS).status, 'unknown');

  const missingPref = P({ userId: 'x3', fields: { gender: 'male', gender_preference: [] } });
  assert.equal(evaluateDirection(missingPref, asker, OPTS).status, 'unknown');

  const lowConfidence = P({ userId: 'x4', fields: { gender: 'male' }, confidence: { gender: 0.5 } });
  assert.equal(evaluateDirection(asker, lowConfidence, OPTS).status, 'unknown');
});

test('nonbinary 只有对方偏好显式包含时才通过', () => {
  const nb = P({ userId: 'nb', fields: { gender: 'nonbinary', gender_preference: ['male'] } });
  const maleOpen = P({ userId: 'm1', fields: { gender: 'male', gender_preference: ['female', 'nonbinary'] } });
  const maleStrict = P({ userId: 'm2', fields: { gender: 'male', gender_preference: ['female'] } });
  assert.equal(evaluateDirection(nb, maleOpen, OPTS).status, 'pass');
  assert.equal(evaluateDirection(maleOpen, nb, OPTS).status, 'pass');
  // 单向成立不算：对方偏好里没有 nonbinary，反方向必须 fail
  assert.equal(evaluateDirection(maleStrict, nb, OPTS).status, 'fail');
});

test('18+ 与年龄偏好：未成年 fail、超范围 fail、未设偏好不限制', () => {
  const adult = P({ userId: 'adult', fields: { gender: 'male', gender_preference: ['female'] } });
  const minor = P({ userId: 'minor', fields: { gender: 'female', birth_date: '2012-01-01', gender_preference: ['male'] } });
  assert.equal(evaluateDirection(adult, minor, OPTS).status, 'fail');
  assert.ok(codes(evaluateDirection(adult, minor, OPTS)).includes('under_18'));

  const picky = P({
    userId: 'picky',
    fields: { gender: 'male', gender_preference: ['female'] },
    prefs: { ageMin: 28, ageMax: 32 }
  });
  const young = P({ userId: 'young', fields: { gender: 'female', birth_date: '2001-01-01' } });
  assert.equal(evaluateDirection(picky, young, OPTS).status, 'fail');
  assert.ok(codes(evaluateDirection(picky, young, OPTS)).includes('age_out_of_range'));
  assert.equal(evaluateDirection(adult, young, OPTS).status, 'pass');
});

test('城市 / 关系期待 / 婚育：不一致 fail，缺失 unknown', () => {
  const a = P({ userId: 'a', fields: { gender: 'male', gender_preference: ['female'], city: '上海', relationship_status: ['long_term'], wants_kids: 'yes' } });
  const sameCity = P({ userId: 'b', fields: { gender: 'female', city: '上海', relationship_status: ['long_term'], wants_kids: 'yes' } });
  assert.equal(evaluateDirection(a, sameCity, OPTS).status, 'pass');

  const otherCity = P({ userId: 'c', fields: { gender: 'female', city: '北京', relationship_status: ['long_term'], wants_kids: 'yes' } });
  assert.equal(evaluateDirection(a, otherCity, OPTS).status, 'fail');

  const noCity = P({ userId: 'd', fields: { gender: 'female', city: undefined, relationship_status: ['long_term'], wants_kids: 'yes' } });
  assert.equal(evaluateDirection(a, noCity, OPTS).status, 'unknown');

  const noRelationship = P({ userId: 'e', fields: { gender: 'female', city: '上海', relationship_status: [], wants_kids: 'yes' } });
  assert.equal(evaluateDirection(a, noRelationship, OPTS).status, 'unknown');

  const casual = P({ userId: 'f', fields: { gender: 'female', city: '上海', relationship_status: ['casual'], wants_kids: 'yes' } });
  assert.equal(evaluateDirection(a, casual, OPTS).status, 'fail');

  const noKids = P({ userId: 'g', fields: { gender: 'female', city: '上海', relationship_status: ['long_term'], wants_kids: 'no' } });
  assert.equal(evaluateDirection(a, noKids, OPTS).status, 'fail');
  assert.ok(codes(evaluateDirection(a, noKids, OPTS)).includes('kids_conflict'));

  const openKids = P({ userId: 'h', fields: { gender: 'female', city: '上海', relationship_status: ['long_term'], wants_kids: 'maybe' } });
  assert.equal(evaluateDirection(a, openKids, OPTS).status, 'pass');

  const unknownKids = P({ userId: 'i', fields: { gender: 'female', city: '上海', relationship_status: ['long_term'], wants_kids: undefined } });
  assert.equal(evaluateDirection(a, unknownKids, OPTS).status, 'unknown');
});

test('fail 优先于 unknown（同方向多项不通过时状态取 fail）', () => {
  const a = P({ userId: 'a', fields: { gender: 'male', gender_preference: ['female'] } });
  const b = P({ userId: 'b', fields: { gender: 'female', city: undefined, relationship_status: ['casual'], wants_kids: undefined } });
  const gate = evaluateDirection(a, b, OPTS);
  assert.equal(gate.status, 'fail');
});

test('账号级入池：suspended / 审核中 / 未准入 / undisclosed 各自给出跳过原因', () => {
  const ok = P({ userId: 'ok' });
  assert.deepEqual(checkAccountEligibility(ok, { maleRequiresReview: true }).reason, null);

  assert.equal(checkAccountEligibility(P({ userId: 's', status: 'suspended' }), {}).reason, 'suspended');
  assert.equal(checkAccountEligibility(P({ userId: 'm', fields: { gender: 'male' }, reviewStatus: 'pending' }), { maleRequiresReview: true }).reason, 'male_review_pending');
  assert.equal(checkAccountEligibility(P({ userId: 'm2', fields: { gender: 'male' }, reviewStatus: 'pending' }), { maleRequiresReview: false }).eligible, true);
  assert.equal(checkAccountEligibility(P({ userId: 'n', admitted: false }), {}).reason, 'not_admitted');
  assert.equal(checkAccountEligibility(P({ userId: 'u', fields: { gender: 'undisclosed' } }), {}).reason, 'not_admitted');
});

test('封禁 scope：只有 matching / all 且 active 才拦', () => {
  assert.equal(banBlocksMatching(null), false);
  assert.equal(banBlocksMatching({ scope: 'login', status: 'active' }), false);
  assert.equal(banBlocksMatching({ scope: 'matching', status: 'active' }), true);
  assert.equal(banBlocksMatching({ scope: 'all', status: 'active' }), true);
  assert.equal(banBlocksMatching({ scope: 'all', status: 'lifted' }), false);
});
