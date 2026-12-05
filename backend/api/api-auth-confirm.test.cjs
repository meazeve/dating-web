'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withApi } = require('./test-support/harness.cjs');

const USER_ID = '33333333-3333-4333-8333-333333333333';
const SUPABASE_URL = 'https://example.supabase.co';
const SERVICE_KEY = 'service-role-test-key';

function enabledEnv() {
  return {
    AUTH_AUTO_CONFIRM: '1',
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY
  };
}

function fetchStub(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

test('自动确认默认关闭：POST /api/auth/confirm-signup 返回 404', async () => {
  await withApi({}, async api => {
    const res = await api.request('POST', '/api/auth/confirm-signup', { body: { userId: USER_ID } });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');
    assert.equal(res.body.data, null);
  });
});

test('AUTH_AUTO_CONFIRM=1：PUT Supabase 管理接口并返回 confirmed', async () => {
  const fetchFn = fetchStub(() => ({ ok: true, status: 200, async text() { return '{"id":"x"}'; } }));
  await withApi({ env: enabledEnv(), fetch: fetchFn }, async api => {
    const res = await api.request('POST', '/api/auth/confirm-signup', { body: { userId: USER_ID } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { userId: USER_ID, confirmed: true });

    assert.equal(fetchFn.calls.length, 1);
    const call = fetchFn.calls[0];
    assert.equal(call.url, SUPABASE_URL + '/auth/v1/admin/users/' + USER_ID);
    assert.equal(call.init.method, 'PUT');
    assert.deepEqual(JSON.parse(call.init.body), { email_confirm: true });
    assert.equal(call.init.headers.apikey, SERVICE_KEY);
    assert.equal(call.init.headers.Authorization, 'Bearer ' + SERVICE_KEY);
    assert.equal(res.text.includes(SERVICE_KEY), false, '响应里不能出现 service_role');
  });
});

test('非法 userId：4xx 校验错误', async () => {
  await withApi({ env: enabledEnv(), fetch: fetchStub(() => ({ ok: true, status: 200 })) }, async api => {
    const res = await api.request('POST', '/api/auth/confirm-signup', { body: { userId: 'not-a-uuid' } });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.equal(res.body.error.details.field, 'userId');
  });
});

test('上游失败：返回 502，且不回传上游细节', async () => {
  const fetchFn = fetchStub(() => ({ ok: false, status: 500, async text() { return '{"msg":"boom"}'; } }));
  await withApi({ env: enabledEnv(), fetch: fetchFn }, async api => {
    const res = await api.request('POST', '/api/auth/confirm-signup', { body: { userId: USER_ID } });
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, 'UPSTREAM_AUTH');
    assert.doesNotMatch(res.text, /boom|service-role-test-key/);
  });
});

test('自动确认按 IP 限流：超过 10 次/分钟返回 429', async () => {
  const fetchFn = fetchStub(() => ({ ok: true, status: 200 }));
  await withApi({ env: enabledEnv(), fetch: fetchFn }, async api => {
    for (let index = 0; index < 10; index += 1) {
      const res = await api.request('POST', '/api/auth/confirm-signup', { body: { userId: USER_ID } });
      assert.equal(res.status, 200, '第 ' + (index + 1) + ' 次应放行');
    }
    const limited = await api.request('POST', '/api/auth/confirm-signup', { body: { userId: USER_ID } });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    assert.equal(fetchFn.calls.length, 10, '被限流后不应再打上游');
  });
});

test('GET /api/config 公开可读，并带 auth 模式字段', async () => {
  await withApi({}, async api => {
    const res = await api.request('GET', '/api/config');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.auth, { autoConfirm: false, mode: 'email-confirm' });
    assert.doesNotMatch(res.text, /service_role|SERVICE_ROLE/i);
  });

  await withApi({ env: enabledEnv() }, async api => {
    const res = await api.request('GET', '/api/config');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.auth, { autoConfirm: true, mode: 'auto-confirm' });
  });
});
