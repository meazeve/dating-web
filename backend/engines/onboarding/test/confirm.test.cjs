'use strict';

/**
 * 确认门槛单测（契约 §6 / §9.5 / §11.2）
 * 未达门槛必须可解释地阻断；达标才写版本；幂等重放不重复写。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const constants = require('../../../core/constants.cjs');
const { createHarness, GOOD_CONVERSATION, USER, OTHER_USER } = require('./fixtures/harness.cjs');

const S = constants.ONBOARDING_STATES;
const KEY_A = '00000000-0000-4000-8000-000000000a01';
const KEY_B = '00000000-0000-4000-8000-000000000a02';
const CONSENTS = { terms: true, privacy: true };

async function reachConfirm(h) {
  const started = await h.engine.startSession({ userId: USER });
  const results = await h.chat(started.session.id, GOOD_CONVERSATION);
  return { sessionId: started.session.id, last: results[results.length - 1] };
}

test('门槛不足：阻断 confirm，返回缺哪些字段，不写版本、不推进状态', async () => {
  const h = createHarness({ engineConfig: { onboarding: { max_turns: { max: 2 } } } });
  const started = await h.engine.startSession({ userId: USER });
  await h.chat(started.session.id, ['我叫阿岚', '我是女生']);

  const r = await h.engine.confirm({
    userId: USER,
    sessionId: started.session.id,
    confirmIdempotencyKey: KEY_A,
    consents: CONSENTS
  });

  assert.equal(r.confirmed, false);
  assert.equal(r.blocked, true);
  assert.equal(r.admitted, false);
  assert.equal(r.admissionReason, 'insufficient_fields');
  assert.equal(r.versionNo, null);
  assert.equal(r.profileVersionId, null);
  assert.equal(r.answeredFields < 9, true);
  assert.equal(r.missingFields.includes('city'), true);
  assert.equal(r.reasons.some(item => item.code === 'insufficient_fields'), true);
  assert.match(r.message, /出生日期还没有填写/);
  assert.deepEqual(r.missingFields, ['birth_date', 'city', 'occupation']);
  assert.doesNotMatch(r.message, /期待对象|expect_text|身高|学历/);

  assert.equal(h.repos.debug.versions(USER).length, 0, '阻断时绝不写版本');
  assert.equal(h.repos.debug.session(started.session.id).state, S.S4_CONFIRM);
});

test('硬门置信度不足：单独报 low_confidence_gates', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);

  const r = await h.engine.confirm({
    userId: USER,
    sessionId,
    confirmIdempotencyKey: KEY_A,
    draftVersion: last.draftVersion,
    fields: { gender: { status: 'answered', value: 'female', confidence: 0.2 } },
    consents: CONSENTS
  });

  assert.equal(r.blocked, true);
  assert.equal(r.admissionReason, 'low_confidence_gates');
  assert.equal(r.lowConfidenceGates.some(item => item.field === 'gender'), true);
  assert.equal(r.gate.answered >= 9, true, '字段数量本身是够的，问题在置信度');
  assert.equal(h.repos.debug.versions(USER).length, 0);
});

test('未同意条款：term_not_accepted 优先于字段问题', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);
  h.repos.debug.revoke(USER, 'terms');

  const r = await h.engine.confirm({
    userId: USER,
    sessionId,
    confirmIdempotencyKey: KEY_A,
    draftVersion: last.draftVersion,
    consents: CONSENTS
  });

  assert.equal(r.blocked, true);
  assert.equal(r.admissionReason, 'term_not_accepted');
  assert.equal(r.reasons[0].code, 'term_not_accepted');
  assert.deepEqual(r.reasons[0].missingConsents, ['terms']);
});

test('达标 confirm：写版本 + 进池 + 生成缺口记录', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);

  const r = await h.engine.confirm({
    userId: USER,
    sessionId,
    confirmIdempotencyKey: KEY_A,
    draftVersion: last.draftVersion,
    consents: CONSENTS
  });

  assert.equal(r.confirmed, true);
  assert.equal(r.blocked, false);
  assert.equal(r.admitted, true);
  assert.equal(r.admissionReason, 'pass');
  assert.equal(r.state, S.S5_POOL_ELIGIBLE);
  assert.equal(r.versionNo, 1);
  assert.match(r.profileVersionId, /^[0-9a-f-]{36}$/);

  const versions = h.repos.debug.versions(USER);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].versionNo, 1);
  assert.equal(versions[0].admitted, true);

  const view = await h.engine.getSession({ userId: USER, sessionId });
  assert.equal(view.session.state, S.S5_POOL_ELIGIBLE);
  assert.equal(view.admission.eligible, true);
  assert.equal(view.session.canAcceptMessage, false);

  assert.equal(h.repos.debug.kbGaps().some(item => item.fieldKey === 'expect_text'), true, '未答字段转 kb_gaps');
});

test('confirm 幂等：同一个 key 重放旧版本，不产生第二个版本', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);

  const first = await h.engine.confirm({
    userId: USER, sessionId, confirmIdempotencyKey: KEY_A, draftVersion: last.draftVersion, consents: CONSENTS
  });
  const again = await h.engine.confirm({
    userId: USER, sessionId, confirmIdempotencyKey: KEY_A, draftVersion: last.draftVersion, consents: CONSENTS
  });

  assert.equal(again.replayed, true);
  assert.equal(again.profileVersionId, first.profileVersionId);
  assert.equal(again.versionNo, first.versionNo);
  assert.equal(h.repos.debug.versions(USER).length, 1);
});

test('终态后换一个 key 再 confirm：STATE_INVALID（不能重开版本）', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);
  await h.engine.confirm({ userId: USER, sessionId, confirmIdempotencyKey: KEY_A, draftVersion: last.draftVersion, consents: CONSENTS });

  await assert.rejects(
    () => h.engine.confirm({ userId: USER, sessionId, confirmIdempotencyKey: KEY_B, consents: CONSENTS }),
    err => err.code === 'STATE_INVALID'
  );
  assert.equal(h.repos.debug.versions(USER).length, 1);
});

test('草稿版本冲突：CONFLICT，且不写版本', async () => {
  const h = createHarness();
  const { sessionId } = await reachConfirm(h);

  await assert.rejects(
    () => h.engine.confirm({ userId: USER, sessionId, confirmIdempotencyKey: KEY_A, draftVersion: 999, consents: CONSENTS }),
    err => err.code === 'CONFLICT' && err.details.expected >= 1
  );
  assert.equal(h.repos.debug.versions(USER).length, 0);
});

test('确认不可跳过：S0/S1/S2/S3 直接 confirm 一律 STATE_INVALID', async () => {
  const h = createHarness();
  const started = await h.engine.startSession({ userId: USER });

  await assert.rejects(
    () => h.engine.confirm({ userId: USER, sessionId: started.session.id, confirmIdempotencyKey: KEY_A, consents: CONSENTS }),
    err => err.code === 'STATE_INVALID' && err.details.reason === 'confirm_not_allowed'
  );

  await h.send(started.session.id, '我叫阿岚');
  await assert.rejects(
    () => h.engine.confirm({ userId: USER, sessionId: started.session.id, confirmIdempotencyKey: KEY_B, consents: CONSENTS }),
    err => err.code === 'STATE_INVALID'
  );
});

test('越权 confirm：别的用户不能确认这个会话', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);

  await assert.rejects(
    () => h.engine.confirm({ userId: OTHER_USER, sessionId, confirmIdempotencyKey: KEY_A, draftVersion: last.draftVersion, consents: CONSENTS }),
    err => err.code === 'FORBIDDEN'
  );
});

test('用户编辑字段覆盖草稿，并以编辑后的资料参与门槛判定', async () => {
  const h = createHarness();
  const { sessionId, last } = await reachConfirm(h);

  const r = await h.engine.confirm({
    userId: USER,
    sessionId,
    confirmIdempotencyKey: KEY_A,
    draftVersion: last.draftVersion,
    fields: {
      city: { status: 'answered', value: '杭州', confidence: 1 },
      nonsense: { status: 'answered', value: 'x', confidence: 1 }
    },
    consents: CONSENTS
  });

  assert.equal(r.confirmed, true);
  assert.deepEqual(r.ignoredFields, ['nonsense'], '未登记字段被忽略而不是报错');
  const version = h.repos.debug.versions(USER)[0];
  assert.equal(version.fields.city.value, '杭州');
  assert.equal(version.fields.city.source, constants.FIELD_SOURCES.USER_EDIT);
});

test('allowPartial：恢复契约 §9.5 的 200 + admitted=false 语义（仍写版本）', async () => {
  const h = createHarness({ engineConfig: { onboarding: { max_turns: { max: 2 } } } });
  const started = await h.engine.startSession({ userId: USER });
  await h.chat(started.session.id, ['我叫阿岚', '我是女生']);

  const r = await h.engine.confirm({
    userId: USER,
    sessionId: started.session.id,
    confirmIdempotencyKey: KEY_A,
    consents: CONSENTS,
    allowPartial: true
  });

  assert.equal(r.confirmed, true);
  assert.equal(r.blocked, false);
  assert.equal(r.admitted, false);
  assert.equal(r.admissionReason, 'insufficient_fields');
  assert.equal(r.state, S.S5_CONFIRMED_NOT_ELIGIBLE);
  assert.equal(h.repos.debug.versions(USER).length, 1);
});
