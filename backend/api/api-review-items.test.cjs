'use strict';

/**
 * /api/admin/review-items 测试（P0 复核队列占位）
 * 覆盖：角色校验、列表过滤、pending-only 处置、404/409、审计、去重键不外泄。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { withApi } = require('./test-support/harness.cjs');

const ADMIN = '11111111-1111-4111-8111-111111111111';
const OPS = '22222222-2222-4222-8222-222222222222';
const USER_A = '33333333-3333-4333-8333-333333333333';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

async function seedRoles(api) {
  for (const userId of [ADMIN, OPS, USER_A]) {
    await api.repos.users.ensureUser({ userId, email: null });
  }
  await api.repos.users.setRole({ userId: ADMIN, role: 'admin' });
  await api.repos.users.setRole({ userId: OPS, role: 'ops' });
}

function captureAudit(api) {
  const events = [];
  const original = api.repos.audit.write.bind(api.repos.audit);
  api.repos.audit.write = async input => {
    events.push(input);
    return original(input);
  };
  return events;
}

test('review-items：user 403；admin/ops 可读，返回项不含 dedupeKey', async () => {
  await withApi({}, async api => {
    await seedRoles(api);
    const item = await api.repos.reviews.createItem({
      source: 'decision_support',
      sourceId: 'inf_1',
      subjectUserId: USER_A,
      matchId: null,
      severity: 'high',
      summary: '收入相关推断：可能更看重稳定（推测）',
      payload: { label: '收入', subjectSide: 'a' },
      dedupeKey: 'decision_support:match-1:inf_1'
    });

    let res = await api.request('GET', '/api/admin/review-items', { user: USER_A });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');

    const events = captureAudit(api);
    res = await api.request('GET', '/api/admin/review-items', { user: ADMIN });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.items.length, 1);
    assert.equal(res.body.data.items[0].id, item.id);
    assert.equal(res.body.data.items[0].status, 'pending');
    assert.equal(res.body.data.items[0].severity, 'high');
    assert.equal(res.body.data.items[0].dedupeKey, undefined);
    assert.doesNotMatch(res.text, /decision_support:match-1:inf_1/);
    assert.ok(events.some(event => event.action === 'admin.review_items.read'));

    res = await api.request('GET', '/api/admin/review-items?source=moderation', { user: OPS });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.items.length, 0);
    assert.equal(res.body.data.nextCursor, null);
  });
});

test('review-items：pending-only 处置、404、409、决策过滤与审计', async () => {
  await withApi({}, async api => {
    await seedRoles(api);
    const item = await api.repos.reviews.createItem({
      source: 'decision_support',
      subjectUserId: USER_A,
      severity: 'high',
      summary: '健康相关推断：可能重视作息（推测）',
      dedupeKey: 'decision_support:match-2:inf_1'
    });
    const events = captureAudit(api);

    let res = await api.request('POST', '/api/admin/review-items/' + item.id + '/resolve', {
      user: OPS,
      body: { decision: 'review', reason: '人工确认无风险' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'reviewed');
    assert.equal(res.body.data.decision, 'review');
    assert.equal(res.body.data.decisionReason, '人工确认无风险');
    assert.equal(res.body.data.dedupeKey, undefined);
    assert.ok(events.some(event => event.action === 'admin.review_items.resolve'));

    res = await api.request('POST', '/api/admin/review-items/' + item.id + '/resolve', {
      user: ADMIN,
      body: { decision: 'dismiss' }
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'STATE_INVALID');

    res = await api.request('POST', '/api/admin/review-items/' + UNKNOWN + '/resolve', {
      user: ADMIN,
      body: { decision: 'dismiss' }
    });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');

    res = await api.request('POST', '/api/admin/review-items/' + item.id + '/resolve', {
      user: ADMIN,
      body: { decision: 'approve' }
    });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');

    res = await api.request('GET', '/api/admin/review-items?status=reviewed', { user: ADMIN });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.items.length, 1);
    res = await api.request('GET', '/api/admin/review-items', { user: ADMIN });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.items.length, 0);
  });
});

test('review-items：opaque 错误不泄露内部字段（非法 uuid）', async () => {
  await withApi({}, async api => {
    await seedRoles(api);
    const res = await api.request('POST', '/api/admin/review-items/not-a-uuid/resolve', {
      user: ADMIN,
      body: { decision: 'review' }
    });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');
    assert.doesNotMatch(res.text, /postgres|service_role|stack|at Object/i);
  });
});
