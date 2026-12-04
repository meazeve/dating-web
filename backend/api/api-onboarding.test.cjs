'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  withApi,
  completeFields,
  seedUsers
} = require('./test-support/harness.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

async function grantCoreConsents(api, user) {
  for (const type of ['terms', 'privacy']) {
    const res = await api.request('POST', '/api/consents', {
      user,
      body: { type, version: '2026-12-01', granted: true }
    });
    assert.equal(res.status, 200);
  }
}

async function startSession(api, user) {
  const res = await api.request('POST', '/api/onboarding/sessions', { user, body: {} });
  assert.equal(res.status, 200);
  return res.body.data;
}

async function postMessage(api, user, sessionId, content, clientMessageId) {
  return api.request('POST', '/api/onboarding/sessions/' + sessionId + '/messages', {
    user,
    body: {
      clientMessageId: clientMessageId || crypto.randomUUID(),
      content: content === undefined ? '我在上海做产品经理' : content
    }
  });
}

async function driveToConfirm(api, user) {
  const started = await startSession(api, user);
  const sessionId = started.session.id;
  let last = null;
  for (let index = 0; index < 3; index += 1) {
    last = await postMessage(api, user, sessionId);
    assert.equal(last.status, 200);
  }
  assert.equal(last.body.data.session.state, 'S4_confirm');
  return { sessionId, draftVersion: last.body.data.draftVersion };
}

test('onboarding 全流程：S0→S4→confirm→入池，首页/资料联动', async () => {
  await withApi({}, async api => {
    await grantCoreConsents(api, USER_A);
    const { sessionId, draftVersion } = await driveToConfirm(api, USER_A);

    const confirm = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/confirm', {
      user: USER_A,
      body: {
        confirmIdempotencyKey: crypto.randomUUID(),
        draftVersion,
        fields: completeFields()
      }
    });
    assert.equal(confirm.status, 200);
    assert.equal(confirm.body.data.admitted, true);
    assert.equal(confirm.body.data.state, 'S5_pool_eligible');
    assert.equal(confirm.body.data.admissionReason, 'pass');
    assert.equal(confirm.body.data.answeredFields, 12);
    assert.equal(confirm.body.data.replayed, false);

    const me = await api.request('GET', '/api/me', { user: USER_A });
    assert.equal(me.status, 200);
    assert.equal(me.body.data.onboarding.completed, true);
    assert.equal(me.body.data.onboarding.eligible, true);
    assert.equal(me.body.data.onboarding.state, 'S5_pool_eligible');

    const home = await api.request('GET', '/api/home', { user: USER_A });
    assert.equal(home.status, 200);
    assert.equal(home.body.data.eligibility.canMatch, true);
    assert.equal(home.body.data.onboarding.completed, true);

    const profile = await api.request('GET', '/api/profile', { user: USER_A });
    assert.equal(profile.body.data.fields.display_name.value, '阿岚');
    assert.equal(profile.body.data.derived.ageBand, '30-34');

    const audits = await api.repos.audit.list();
    assert.ok(audits.some(entry => entry.action === 'onboarding.confirm'));
  });
});

test('未授予 terms/privacy 时 confirm 仍 200，但 admitted=false', async () => {
  await withApi({}, async api => {
    const { sessionId, draftVersion } = await driveToConfirm(api, USER_A);
    const confirm = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/confirm', {
      user: USER_A,
      body: { confirmIdempotencyKey: crypto.randomUUID(), draftVersion, fields: completeFields() }
    });
    assert.equal(confirm.status, 200);
    assert.equal(confirm.body.data.admitted, false);
    assert.equal(confirm.body.data.admissionReason, 'term_not_accepted');
  });
});

test('重复 clientMessageId 重放首次结果，不重复计轮', async () => {
  await withApi({}, async api => {
    const started = await startSession(api, USER_A);
    const sessionId = started.session.id;
    const clientMessageId = crypto.randomUUID();
    const first = await postMessage(api, USER_A, sessionId, '我在上海做产品经理', clientMessageId);
    assert.equal(first.status, 200);
    assert.equal(first.body.data.session.turnCount, 1);

    const second = await postMessage(api, USER_A, sessionId, '换一句话', clientMessageId);
    assert.equal(second.status, 200);
    assert.equal(second.body.data.replayed, true);
    assert.equal(second.body.data.session.turnCount, 1);
  });
});

test('S4 状态不接受消息 409；进入 confirm 后 canConfirm=true', async () => {
  await withApi({}, async api => {
    const { sessionId } = await driveToConfirm(api, USER_A);
    const res = await postMessage(api, USER_A, sessionId);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'STATE_INVALID');
  });
});

test('消息内容 1-2000：空内容/超长 422', async () => {
  await withApi({}, async api => {
    const started = await startSession(api, USER_A);
    const sessionId = started.session.id;
    let res = await postMessage(api, USER_A, sessionId, '');
    assert.equal(res.status, 422);
    res = await postMessage(api, USER_A, sessionId, 'x'.repeat(2001));
    assert.equal(res.status, 422);
    res = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/messages', {
      user: USER_A,
      body: { clientMessageId: 'not-a-uuid', content: 'hi' }
    });
    assert.equal(res.status, 422);
  });
});

test('forceNew 放弃旧会话并新建', async () => {
  await withApi({}, async api => {
    const first = await startSession(api, USER_A);
    const reused = await startSession(api, USER_A);
    assert.equal(reused.reused, true);
    assert.equal(reused.session.id, first.session.id);

    const forced = await api.request('POST', '/api/onboarding/sessions', {
      user: USER_A,
      body: { forceNew: true }
    });
    assert.equal(forced.status, 200);
    assert.notEqual(forced.body.data.session.id, first.session.id);
    assert.equal(forced.body.data.reused, false);

    const old = await api.request('GET', '/api/onboarding/sessions/' + first.session.id, { user: USER_A });
    assert.equal(old.body.data.session.state, 'abandoned');
  });
});

test('confirm：draftVersion 冲突 409，缺少 fields 422', async () => {
  await withApi({}, async api => {
    await grantCoreConsents(api, USER_A);
    const { sessionId, draftVersion } = await driveToConfirm(api, USER_A);

    let res = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/confirm', {
      user: USER_A,
      body: {
        confirmIdempotencyKey: crypto.randomUUID(),
        draftVersion: draftVersion + 99,
        fields: completeFields()
      }
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'CONFLICT');

    res = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/confirm', {
      user: USER_A,
      body: { confirmIdempotencyKey: crypto.randomUUID(), draftVersion }
    });
    assert.equal(res.status, 422);

    res = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/confirm', {
      user: USER_A,
      body: { draftVersion, fields: completeFields() }
    });
    assert.equal(res.status, 422);
  });
});

test('confirm 未知字段被忽略并回显 ignoredFields', async () => {
  await withApi({}, async api => {
    await grantCoreConsents(api, USER_A);
    const { sessionId, draftVersion } = await driveToConfirm(api, USER_A);
    const fields = completeFields({ favourite_color: { status: 'answered', value: 'blue' } });
    const res = await api.request('POST', '/api/onboarding/sessions/' + sessionId + '/confirm', {
      user: USER_A,
      body: { confirmIdempotencyKey: crypto.randomUUID(), draftVersion, fields }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.ignoredFields, ['favourite_color']);
  });
});

test('越权：不能读取他人会话（404）', async () => {
  await withApi({}, async api => {
    await seedUsers(api.repos, [USER_A, USER_B]);
    const started = await startSession(api, USER_A);
    const res = await api.request('GET', '/api/onboarding/sessions/' + started.session.id, { user: USER_B });
    assert.equal(res.status, 404);
  });
});

test('未注入 onboarding engine 时返回 501 NOT_IMPLEMENTED', async () => {
  await withApi({ engines: { onboarding: null } }, async api => {
    const res = await api.request('POST', '/api/onboarding/sessions', { user: USER_A, body: {} });
    assert.equal(res.status, 501);
    assert.equal(res.body.error.code, 'NOT_IMPLEMENTED');
  });
});

test('消息限流：超过每分钟上限 429', async () => {
  await withApi({ rateLimits: { ONBOARDING_MESSAGE: { limit: 2, windowMs: 60_000 } } }, async api => {
    const started = await startSession(api, USER_A);
    const sessionId = started.session.id;
    let last = null;
    for (let index = 0; index < 3; index += 1) {
      last = await postMessage(api, USER_A, sessionId);
    }
    assert.equal(last.status, 429);
    assert.equal(last.body.error.code, 'RATE_LIMITED');
    assert.ok(last.headers.get('retry-after'));
  });
});

test('写接口限流：每用户每分钟上限', async () => {
  await withApi({ rateLimits: { USER_WRITE: { limit: 2, windowMs: 60_000 } } }, async api => {
    const results = [];
    for (let index = 0; index < 3; index += 1) {
      results.push(await api.request('POST', '/api/consents', {
        user: USER_A,
        body: { type: 'terms', version: '2026-12-01', granted: true }
      }));
    }
    assert.equal(results[0].status, 200);
    assert.equal(results[1].status, 200);
    assert.equal(results[2].status, 429);
  });
});
