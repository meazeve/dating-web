'use strict';

/**
 * API 安全与通用约定补测（Lane D）
 * 覆盖：CORS 本地端口白名单、同意类型映射、通知已读计数、紧急联系人、滑动窗口限流恢复。
 * 只跑真实 HTTP + fake repo/engine，不联网。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { withApi } = require('./test-support/harness.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

test('CORS：5173 / 8801 / 8080 本地端口在白名单，未知来源 403', async () => {
  await withApi({}, async api => {
    for (const origin of ['http://127.0.0.1:5173', 'http://localhost:8801', 'http://127.0.0.1:8080']) {
      const res = await api.request('OPTIONS', '/api/me', { headers: { origin } });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
    }
    const denied = await api.request('GET', '/api/me', {
      headers: { origin: 'http://evil.example' }
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'FORBIDDEN');
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
  });
});

test('同意：ai_agent 落为 ai_dialogue，sensitive_profile 落为 privacy，并出现在 /api/me', async () => {
  await withApi({}, async api => {
    const first = await api.request('POST', '/api/consents', {
      user: USER_A,
      body: { type: 'ai_agent', version: '2026-12-01', granted: true }
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.consent.type, 'ai_dialogue');
    assert.equal(first.body.data.consent.requestedType, 'ai_agent');

    const second = await api.request('POST', '/api/consents', {
      user: USER_A,
      body: { type: 'sensitive_profile', version: '2026-12-01', granted: true }
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.data.consent.type, 'privacy');

    const me = await api.request('GET', '/api/me', { user: USER_A });
    const types = me.body.data.consents.map(item => item.type).sort();
    assert.deepEqual(types, ['ai_dialogue', 'privacy']);
  });
});

test('通知：markAll 只影响本人，返回 updated 与 unreadCount', async () => {
  await withApi({}, async api => {
    await api.repos.users.ensureUser({ userId: USER_A });
    await api.repos.users.ensureUser({ userId: USER_B });
    await api.repos.notifications.create({
      userId: USER_A,
      type: 'system',
      title: 'A 的通知',
      body: 'hello'
    });
    await api.repos.notifications.create({
      userId: USER_B,
      type: 'system',
      title: 'B 的通知',
      body: 'hello'
    });

    const before = await api.request('GET', '/api/notifications?unread=true', { user: USER_A });
    assert.equal(before.body.data.unreadCount, 1);

    const marked = await api.request('POST', '/api/notifications', {
      user: USER_A,
      body: { markAll: true }
    });
    assert.equal(marked.status, 200);
    assert.equal(marked.body.data.updated, 1);
    assert.equal(marked.body.data.unreadCount, 0);

    const other = await api.request('GET', '/api/notifications?unread=true', { user: USER_B });
    assert.equal(other.body.data.unreadCount, 1);
  });
});

test('紧急联系人：PUT 校验并只返回掩码，GET 可读；非法手机号 422', async () => {
  await withApi({}, async api => {
    const empty = await api.request('GET', '/api/safety/emergency-contact', { user: USER_A });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.data.emergencyContact, null);

    const saved = await api.request('PUT', '/api/safety/emergency-contact', {
      user: USER_A,
      body: { name: '妈妈', phone: '13800138000', relation: '母亲' }
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.data.emergencyContact.name, '妈妈');
    assert.equal(saved.body.data.emergencyContact.phoneMasked.endsWith('8000'), true);
    assert.equal(JSON.stringify(saved.body).includes('13800138000'), false);

    const bad = await api.request('PUT', '/api/safety/emergency-contact', {
      user: USER_A,
      body: { name: '妈妈', phone: 'abc' }
    });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
    assert.equal(bad.body.error.details.field, 'phone');
  });
});

test('限流为滑动窗口：窗口内超限 429，窗口滑过后恢复', async () => {
  let now = new Date('2026-12-04T10:00:00.000Z');
  await withApi({
    clock: () => now,
    rateLimits: { USER_WRITE: { limit: 1, windowMs: 60_000 } }
  }, async api => {
    const first = await api.request('POST', '/api/consents', {
      user: USER_A,
      body: { type: 'terms', version: '2026-12-01', granted: true }
    });
    assert.equal(first.status, 200);
    const blocked = await api.request('POST', '/api/consents', {
      user: USER_A,
      body: { type: 'privacy', version: '2026-12-01', granted: true }
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');
    assert.equal(blocked.headers.get('retry-after') !== null, true);

    now = new Date(now.getTime() + 61_000);
    const after = await api.request('POST', '/api/consents', {
      user: USER_A,
      body: { type: 'privacy', version: '2026-12-01', granted: true }
    });
    assert.equal(after.status, 200);
  });
});

test('幂等键：相同 body 重放、不同 body 409（reports）', async () => {
  const crypto = require('node:crypto');
  await withApi({}, async api => {
    await api.repos.users.ensureUser({ userId: USER_A });
    await api.repos.users.ensureUser({ userId: USER_B });
    const key = crypto.randomUUID();
    const body = { targetUserId: USER_B, reason: 'spam', detail: '广告' };
    const first = await api.request('POST', '/api/reports', {
      user: USER_A,
      headers: { 'idempotency-key': key },
      body
    });
    assert.equal(first.status, 200);
    const replay = await api.request('POST', '/api/reports', {
      user: USER_A,
      headers: { 'idempotency-key': key },
      body
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.data.replayed, true);
    assert.equal(replay.body.data.report.id, first.body.data.report.id);

    const conflict = await api.request('POST', '/api/reports', {
      user: USER_A,
      headers: { 'idempotency-key': key },
      body: { targetUserId: USER_B, reason: 'harassment', detail: '别的理由' }
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  });
});
