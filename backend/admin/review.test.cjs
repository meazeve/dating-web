'use strict';

// 举报复核闭环（双端同步）回归测试。
//
// 核心不变量：
//   1. 只有一份事实 —— 建议写 mvp_review_item，举报状态在 mvp_report；
//      后台没有任何能改举报状态的路由（处置权归产品 API 超管）。
//   2. 客服（support）能写建议、能读自己建议的状态；ops 能读建议队列但写不了建议。
//   3. 双端读到的是同一条建议：客服队列带 suggestion_status，ops 队列带同一行。
//   4. 匿名 / 越权 / 非法输入全部被拒。
//   5. 数据库未接入时返回 503，绝不用假数据假装建议成功。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminServer } = require('./server.cjs');
const { makeConfig, createFakeStore, createFakeAuthClient, createFakeLlm } = require('./test-helpers.cjs');

const REPORT_ID = '33333333-cccc-4ccc-8ccc-333333333333';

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

async function login(base, email) {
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
  };
}

async function suggest(ctx, session, body) {
  return call(`${ctx.support}/api/reports/${REPORT_ID}/suggest`, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf, body,
  });
}

test('客服可写建议：返回成功并写 report_suggest_create 审计', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await login(ctx.support, 'support@example.com');
  const response = await suggest(ctx, session, { suggestedAction: 'suspend', note: '疑似诈骗，建议临时停权' });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.data.suggestion.suggested_action, 'suspend');
  assert.equal(response.data.suggestion.status, 'pending');
  assert.equal(response.data.readonly, false);
  assert.match(response.data.audited, /report_suggest_create/);
});

test('同一客服重复提交是更新而非插新行（幂等）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await login(ctx.support, 'support@example.com');
  const first = await suggest(ctx, session, { suggestedAction: 'warn', note: '第一次建议' });
  assert.equal(first.status, 200, first.text);
  const second = await suggest(ctx, session, { suggestedAction: 'ban', note: '改主意：建议封禁' });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.data.suggestion.note, '改主意：建议封禁');
  const reviews = await call(`${ctx.ops}/api/reviews`, { cookie: (await login(ctx.ops, 'ops@example.com')).cookie });
  assert.equal(reviews.status, 200, reviews.text);
  assert.equal(reviews.data.reviews.length, 1, '重复提交不应新增第二行');
  assert.equal(reviews.data.reviews[0].suggested_action, 'ban');
});

test('ops 可读复核队列，且看到的是同一条建议 + 举报处置状态（双端同步）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const support = await login(ctx.support, 'support@example.com');
  const written = await suggest(ctx, support, { suggestedAction: 'dismiss', note: '证据不足' });
  assert.equal(written.status, 200, written.text);
  const opsSession = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/reviews`, { cookie: opsSession.cookie });
  assert.equal(response.status, 200, response.text);
  const item = response.data.reviews.find(r => r.id === written.data.suggestion.id);
  assert.ok(item, 'ops 应能看到客服刚写的建议');
  assert.equal(item.note, '证据不足');
  assert.equal(item.report_status, 'open', '复核队列应带出举报当前状态');
  assert.equal(response.data.readonly, true, 'ops 复核队列只读');
  // 客服端回读：同一条建议的状态应一致
  const queue = await call(`${ctx.support}/api/reports`, { cookie: support.cookie });
  assert.equal(queue.status, 200);
  const row = queue.data.reports.find(r => r.id === REPORT_ID);
  assert.equal(row.suggestion_status, 'pending');
  assert.equal(row.suggested_action, 'dismiss');
});

test('ops 无写建议权（403），客服无读复核队列权（403）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const opsSession = await login(ctx.ops, 'ops@example.com');
  const opsSuggest = await call(`${ctx.support}/api/reports/${REPORT_ID}/suggest`, {
    method: 'POST', cookie: opsSession.cookie, csrf: opsSession.csrf,
    body: { suggestedAction: 'ban', note: '越权尝试' },
  });
  assert.equal(opsSuggest.status, 403, opsSuggest.text);
  assert.equal(opsSuggest.data.error, 'forbidden');
  const supportSession = await login(ctx.support, 'support@example.com');
  const supportReview = await call(`${ctx.ops}/api/reviews`, { cookie: supportSession.cookie });
  assert.equal(supportReview.status, 403, supportReview.text);
});

test('未登录访问建议与复核接口均 401', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const suggestAnon = await call(`${ctx.support}/api/reports/${REPORT_ID}/suggest`, {
    method: 'POST', csrf: 'x', body: { suggestedAction: 'warn', note: '匿名' },
  });
  assert.equal(suggestAnon.status, 401);
  const reviewAnon = await call(`${ctx.ops}/api/reviews`);
  assert.equal(reviewAnon.status, 401);
});

test('非法输入被拒：动作不在枚举 / 建议内容空或超长 / id 格式错', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await login(ctx.support, 'support@example.com');
  const cases = [
    { body: { suggestedAction: 'nuke', note: 'x' }, status: 400 },
    { body: { suggestedAction: 'warn', note: '   ' }, status: 400 },
    { body: { suggestedAction: 'warn', note: 'x'.repeat(501) }, status: 400 },
  ];
  for (const item of cases) {
    const response = await suggest(ctx, session, item.body);
    assert.equal(response.status, item.status, response.text);
  }
  const badId = await call(`${ctx.support}/api/reports/not-a-uuid/suggest`, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf,
    body: { suggestedAction: 'warn', note: 'x' },
  });
  assert.equal(badId.status, 400, badId.text);
  const badStatus = await call(`${ctx.ops}/api/reviews?status=nope`, {
    cookie: (await login(ctx.ops, 'ops@example.com')).cookie,
  });
  assert.equal(badStatus.status, 400, badStatus.text);
});

test('数据库未接入时返回 503（suggest / reviews 都不可用）', async t => {
  const ctx = await start({ storeOptions: { missing: ['reports', 'reviews'] } });
  t.after(ctx.close);
  const support = await login(ctx.support, 'support@example.com');
  const response = await suggest(ctx, support, { suggestedAction: 'warn', note: '测试' });
  assert.equal(response.status, 503, response.text);
  assert.equal(response.data.error, 'not_connected');
  const opsSession = await login(ctx.ops, 'ops@example.com');
  const reviews = await call(`${ctx.ops}/api/reviews`, { cookie: opsSession.cookie });
  assert.equal(reviews.status, 503, reviews.text);
  assert.equal(reviews.data.error, 'not_connected');
});

test('仍然没有任何能改举报状态的路由（处置权不因新增建议而扩大）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const session = await login(ctx.support, 'support@example.com');
  for (const base of [ctx.support, ctx.ops]) {
    for (const [method, path] of [
      ['POST', `/api/reports/${REPORT_ID}/resolve`],
      ['PATCH', `/api/reports/${REPORT_ID}`],
      ['DELETE', `/api/reports/${REPORT_ID}`],
      ['POST', `/api/reviews/${REPORT_ID}/resolve`],
    ]) {
      const response = await call(`${base}${path}`, {
        method, cookie: session.cookie, csrf: session.csrf, body: { action: 'ban' },
      });
      assert.equal(response.status, 404, `${base}${method} ${path}: ${response.text}`);
    }
  }
});
