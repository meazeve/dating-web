'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { withApi } = require('./test-support/harness.cjs');

const SUPABASE_URL = 'https://example.supabase.co';

function envWith(url) {
  return { SUPABASE_URL: url, SUPABASE_ANON_KEY: 'anon-test' };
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

/* 原生 http 请求：不跟随 3xx 跳转，用于断言 303 + Location（fetch 会自动跟随）。 */
function rawGet(base, path) {
  return new Promise((resolve, reject) => {
    http.get(base + path, res => {
      res.resume();
      resolve({ status: res.statusCode, location: res.headers.location || null, text: '' });
    }).on('error', reject);
  });
}

test('GET /auth/v1/verify：原样转发到 Supabase 网关，3xx Location 透传', async () => {
  const fetchFn = fetchStub(() => ({
    ok: false,
    status: 303,
    headers: { get: name => (name === 'location' ? 'http://127.0.0.1:8080#token=abc&type=recovery' : null) },
    async text() { return ''; }
  }));
  await withApi({ env: envWith(SUPABASE_URL), fetch: fetchFn }, async api => {
    const res = await rawGet(api.base, '/auth/v1/verify?token=abc&type=recovery&redirect_to=http%3A%2F%2F127.0.0.1%3A8080');
    assert.equal(res.status, 303);
    assert.equal(res.location, 'http://127.0.0.1:8080#token=abc&type=recovery');
    assert.equal(fetchFn.calls.length, 1);
    assert.equal(fetchFn.calls[0].url, SUPABASE_URL + '/auth/v1/verify?token=abc&type=recovery&redirect_to=http%3A%2F%2F127.0.0.1%3A8080');
    assert.equal(fetchFn.calls[0].init.method, 'GET');
    assert.equal(fetchFn.calls[0].init.redirect, 'manual');
  });
});

test('GET /auth/v1/verify：上游 200 时透传正文与状态', async () => {
  const fetchFn = fetchStub(() => ({
    ok: true,
    status: 200,
    headers: { get: name => (name === 'content-type' ? 'text/html' : null) },
    async text() { return '<html>mock ok</html>'; }
  }));
  await withApi({ env: envWith(SUPABASE_URL), fetch: fetchFn }, async api => {
    const res = await api.request('GET', '/auth/v1/verify?token=x');
    assert.equal(res.status, 200);
    assert.match(res.text, /mock ok/);
  });
});

test('GET /auth/v1/verify：上游失败返回 502，不回传上游细节', async () => {
  const fetchFn = fetchStub(() => ({
    ok: false,
    status: 500,
    headers: { get: () => null },
    async text() { return '{"msg":"boom"}'; }
  }));
  await withApi({ env: envWith(SUPABASE_URL), fetch: fetchFn }, async api => {
    const res = await api.request('GET', '/auth/v1/verify?token=x');
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, 'UPSTREAM_AUTH');
    assert.doesNotMatch(res.text, /boom/);
  });
});

test('非 verify 的 auth 路径不受影响：POST /auth/v1/verify 仍 404，普通 GET 仍 404', async () => {
  await withApi({ env: envWith(SUPABASE_URL), fetch: fetchStub(() => ({ ok: true, status: 200, async text() { return ''; } })) }, async api => {
    const post = await api.request('POST', '/auth/v1/verify', { body: {} });
    assert.equal(post.status, 404);
    const other = await api.request('GET', '/api/nonexistent');
    assert.equal(other.status, 404);
  });
});

test('未配置 SUPABASE_URL：verify 代理返回 502 UPSTREAM_AUTH', async () => {
  await withApi({ env: {}, fetch: fetchStub(() => ({ ok: true, status: 200, async text() { return ''; } })) }, async api => {
    const res = await api.request('GET', '/auth/v1/verify?token=x');
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, 'UPSTREAM_AUTH');
  });
});