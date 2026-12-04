'use strict';

// 举报队列（客服只读）回归测试。
// 核心边界：客服能看、ops 被拒、匿名被拒；只返回最小字段，无 email / detail 原文 / 证据内容；
// 每次查看写 report_queue_view 审计；没有写接口（处置权归产品 API 超管）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminServer } = require('./server.cjs');
const { makeConfig, createFakeStore, createFakeAuthClient, createFakeLlm } = require('./test-helpers.cjs');

async function start(options = {}) {
  const config = makeConfig(options.config);
  const store = options.store || createFakeStore(options.storeOptions);
  const server = createAdminServer({
    config,
    store,
    authClient: options.authClient || createFakeAuthClient(),
    llm: options.llm || createFakeLlm(),
    log: () => {},
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    server, store, config, origin,
    support: `${origin}/${config.supportPath}`,
    ops: `${origin}/${config.opsPath}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function call(url, { method = 'GET', cookie, csrf, body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: response.status, data, text };
}

// 用底层 fetch 拿 set-cookie（call 简化版不透传响应头）。
async function loginFull(base, email) {
  const response = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'correct-password' }),
  });
  const data = await response.json();
  return {
    status: response.status,
    cookie: (response.headers.get('set-cookie') || '').split(';')[0],
    csrf: data && data.csrf_token,
    data,
  };
}

test('举报队列：未登录 401，且不泄露后台存在', async t => {
  const ctx = await start();
  t.after(ctx.close);
  for (const base of [ctx.support, ctx.ops]) {
    const response = await call(`${base}/api/reports`);
    assert.equal(response.status, 401);
    assert.equal(response.data.error, 'unauthenticated');
  }
});

test('举报队列：客服可读，返回最小字段且无 PII / 证据原文', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await loginFull(ctx.support, 'support@example.com');
  assert.equal(session.status, 200, JSON.stringify(session.data));

  const response = await call(`${ctx.support}/api/reports`, { cookie: session.cookie });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.data.readonly, true);
  assert.match(response.data.audited, /report_queue_view/);
  assert.equal(response.data.reports.length, 1);

  const row = response.data.reports[0];
  assert.equal(row.reason, 'spam');
  assert.equal(row.status, 'open');
  assert.equal(typeof row.has_detail, 'boolean');
  assert.equal(typeof row.evidence_count, 'number');
  // 脱敏边界：不返回 detail 原文 / evidence 内容 / 任何 email。
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'detail'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'evidence'), false);
  assert.equal(JSON.stringify(response.data).includes('@'), false);
});

test('举报队列：ops 不能读（support / super_admin 与 ops 不可比）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await loginFull(ctx.ops, 'ops@example.com');
  assert.equal(session.status, 200);
  const response = await call(`${ctx.ops}/api/reports`, { cookie: session.cookie });
  assert.equal(response.status, 403, response.text);
  assert.equal(response.data.error, 'forbidden');
});

test('举报队列：状态过滤非法值返回 400，不触达数据层', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await loginFull(ctx.support, 'support@example.com');
  const response = await call(`${ctx.support}/api/reports?status=bogus`, { cookie: session.cookie });
  assert.equal(response.status, 400);
  assert.equal(response.data.error, 'bad_request');
});

test('举报队列：客服没有自查审计权限（边界不因新功能扩大）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await loginFull(ctx.support, 'support@example.com');
  const response = await call(`${ctx.support}/api/audit/self`, { cookie: session.cookie });
  // 新增举报队列后，support 仍不应获得 audit.read_self。
  assert.equal(response.status, 403);
});

test('举报队列：store 层用对 token 与参数，且不支持写操作', () => {
  const { loadContract } = require('./contract.cjs');
  const store = createFakeStore();
  const contract = loadContract({});
  assert.equal(contract.rpc.supportReportQueue, 'p3_support_report_queue');
  assert.equal(typeof store.reports.queue, 'function');
  assert.equal(typeof store.reports.resolve, 'undefined', '客服后台不应有处置方法');
});

test('举报队列：RPC 未接入时返回 503 not_connected，不用假数据顶替', async t => {
  const ctx = await start({ storeOptions: { missing: ['reports'] } });
  t.after(ctx.close);
  const session = await loginFull(ctx.support, 'support@example.com');
  assert.equal(session.status, 200);
  const response = await call(`${ctx.support}/api/reports`, { cookie: session.cookie });
  assert.equal(response.status, 503, response.text);
  assert.equal(response.data.error, 'not_connected');
});

test('举报队列：会话里没有写举报的路由（无处置接口）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await loginFull(ctx.support, 'support@example.com');
  const writes = [
    ['POST', '/api/reports'],
    ['POST', '/api/reports/33333333-cccc-4ccc-8ccc-333333333333/resolve'],
    ['PATCH', '/api/reports/33333333-cccc-4ccc-8ccc-333333333333'],
    ['DELETE', '/api/reports/33333333-cccc-4ccc-8ccc-333333333333'],
  ];
  for (const [method, path] of writes) {
    const response = await call(`${ctx.support}${path}`, {
      method, cookie: session.cookie, csrf: session.csrf, body: { action: 'ban' },
    });
    assert.equal(response.status, 404, `${method} ${path}: ${response.text}`);
  }
});
