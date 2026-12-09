const test = require('node:test');
const assert = require('node:assert/strict');
const { createApiClient, createDatingApi, ApiError, statusToCode } = require('../api-client.js');

/* ---------- fake fetch 工具 ---------- */

function jsonResponse(status, body, headers) {
  const map = Object.assign({}, headers || {});
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        return map[key] !== undefined ? map[key] : null;
      }
    },
    async text() { return body === undefined ? '' : JSON.stringify(body); }
  };
}

function envelope(data, requestId = 'rid-1') {
  return { ok: true, data, error: null, requestId };
}

function failure(status, code, message, details, requestId = 'rid-err') {
  return jsonResponse(status, { ok: false, data: null, error: { code, message, details: details || null }, requestId }, { 'x-request-id': requestId });
}

function recorder(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, headers: init.headers, body: init.body });
    return handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const UUID = () => '11111111-1111-4111-8111-111111111111';

function makeClient(fetchImpl, extra) {
  return createApiClient(Object.assign({ fetch: fetchImpl, base: 'http://api.test', token: 'tok-1', uuid: UUID }, extra || {}));
}

/* ---------- 成功路径 ---------- */

test('GET 成功：拼 query、带 Bearer、返回 data 并记录 requestId', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({ items: [1] }, 'rid-42')));
  const api = makeClient(fetchFn);
  const data = await api.get('/api/dates', { query: { scope: 'upcoming', limit: 20, skip: null } });
  assert.deepEqual(data, { items: [1] });
  assert.equal(fetchFn.calls.length, 1);
  assert.equal(fetchFn.calls[0].url, 'http://api.test/api/dates?scope=upcoming&limit=20');
  assert.equal(fetchFn.calls[0].headers.Authorization, 'Bearer tok-1');
  assert.equal(fetchFn.calls[0].headers['Content-Type'], undefined, 'GET 不应带 Content-Type');
  assert.equal(api.lastMeta().requestId, 'rid-42');
  assert.equal(api.lastMeta().status, 200);
});

test('POST 自动生成 Idempotency-Key 并序列化 body', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({ ok: 1 })));
  const api = makeClient(fetchFn);
  await api.post('/api/feedback', { rating: 4 });
  const call = fetchFn.calls[0];
  assert.equal(call.init.method, 'POST');
  assert.equal(call.headers['Idempotency-Key'], UUID());
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(call.body), { rating: 4 });
});

test('开发模式注入 x-dev-user-id，不注入 Authorization', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({})));
  const api = makeClient(fetchFn, { token: null, devUserId: 'dev-user-1', devRole: 'admin' });
  await api.get('/api/me');
  assert.equal(fetchFn.calls[0].headers['x-dev-user-id'], 'dev-user-1');
  assert.equal(fetchFn.calls[0].headers['x-dev-role'], 'admin');
  assert.equal(fetchFn.calls[0].headers.Authorization, undefined);
});

test('token 支持函数（惰性读取 Supabase 会话）', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({})));
  let token = 'first';
  const api = makeClient(fetchFn, { token: () => token });
  await api.get('/api/me');
  token = 'second';
  await api.get('/api/me');
  assert.equal(fetchFn.calls[0].headers.Authorization, 'Bearer first');
  assert.equal(fetchFn.calls[1].headers.Authorization, 'Bearer second');
});

/* ---------- 错误路径 ---------- */

test('422 包络错误 → ApiError 带 code/message/details/requestId', async () => {
  const fetchFn = recorder(() => failure(422, 'VALIDATION_ERROR', '字段 birth_date 不是合法日期', { field: 'birth_date' }));
  const api = makeClient(fetchFn);
  await assert.rejects(() => api.put('/api/profile', { fields: {} }), err => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.code, 'VALIDATION_ERROR');
    assert.equal(err.status, 422);
    assert.equal(err.requestId, 'rid-err');
    assert.deepEqual(err.details, { field: 'birth_date' });
    assert.equal(err.network, false);
    return true;
  });
  assert.equal(fetchFn.calls.length, 1, '4xx 不重试');
});

test('HTTP 200 但 ok:false 也按错误处理', async () => {
  const fetchFn = recorder(() => jsonResponse(200, { ok: false, data: null, error: { code: 'FORBIDDEN', message: '无权访问' }, requestId: 'rid-x' }));
  const api = makeClient(fetchFn);
  await assert.rejects(() => api.get('/api/me'), err => err.code === 'FORBIDDEN');
});

test('401 → AUTH_REQUIRED 且触发 onUnauthorized（只触发一次）', async () => {
  let hits = 0;
  const fetchFn = recorder(() => failure(401, 'AUTH_REQUIRED', '需要登录'));
  const api = makeClient(fetchFn, { onUnauthorized: () => { hits += 1; } });
  await assert.rejects(() => api.get('/api/me'), err => err.code === 'AUTH_REQUIRED' && err.status === 401);
  await assert.rejects(() => api.get('/api/profile'), err => err.code === 'AUTH_REQUIRED');
  assert.equal(hits, 1);
});

test('401 时用 refreshToken 换新 token 后重试一次', async () => {
  const fetchFn = recorder((url, init, n) => (n === 1 ? failure(401, 'AUTH_INVALID', '过期') : jsonResponse(200, envelope({ id: 'u1' }))));
  let refreshed = 0;
  const api = makeClient(fetchFn, {
    refreshToken: async () => { refreshed += 1; return 'tok-2'; }
  });
  const data = await api.get('/api/me');
  assert.deepEqual(data, { id: 'u1' });
  assert.equal(refreshed, 1);
  assert.equal(fetchFn.calls[0].headers.Authorization, 'Bearer tok-1');
  assert.equal(fetchFn.calls[1].headers.Authorization, 'Bearer tok-2');
});

test('超时 → NETWORK 错误且 timeout=true', async () => {
  const fetchFn = () => new Promise(() => {});
  const api = makeClient(fetchFn, { timeoutMs: 30 });
  const started = Date.now();
  await assert.rejects(() => api.get('/api/home'), err => {
    assert.equal(err.code, 'NETWORK');
    assert.equal(err.timeout, true);
    assert.equal(err.network, true);
    return true;
  });
  assert.ok(Date.now() - started < 3000);
});

test('网络异常：GET 默认可重试，受 retries 上限与退避总预算约束', async () => {
  let calls = 0;
  const fetchFn = async () => { calls += 1; throw new TypeError('Failed to fetch'); };
  const api = makeClient(fetchFn);
  await assert.rejects(() => api.get('/api/home'), err => err.network === true && err.code === 'NETWORK');
  assert.equal(calls, 2, '默认 retries=1：首发 + 1 次重试');
});

test('retries:0 显式关闭重试时，网络异常也只发一次', async () => {
  let calls = 0;
  const fetchFn = async () => { calls += 1; throw new TypeError('Failed to fetch'); };
  const api = makeClient(fetchFn);
  await assert.rejects(() => api.post('/api/agent/threads/t1/messages', { content: 'x' }, { retries: 0, idempotencyKey: UUID() }), err => err.network === true);
  assert.equal(calls, 1);
});

/* ---------- 幂等重试 ---------- */

test('写接口显式 idempotencyKey + retrySafe 遇 503 用同一个 Idempotency-Key 重试', async () => {
  const key = UUID();
  const fetchFn = recorder((url, init, n) => (n === 1 ? failure(503, 'UPSTREAM_DB', '数据库暂不可用') : jsonResponse(200, envelope({ matchId: 'm1' }))));
  const api = makeClient(fetchFn);
  const data = await api.post('/api/matches/m1/decision', { decision: 'accept' }, { idempotencyKey: key, retrySafe: true });
  assert.deepEqual(data, { matchId: 'm1' });
  assert.equal(fetchFn.calls.length, 2);
  const keys = fetchFn.calls.map(call => call.headers['Idempotency-Key']);
  assert.equal(keys[0], keys[1], '重试必须复用同一个幂等键');
  assert.equal(keys[0], key);
});

test('写接口未声明 retrySafe 时一律不重试（即使自动生成了幂等键）', async () => {
  const fetchFn = recorder(() => failure(503, 'UPSTREAM_DB', '数据库暂不可用'));
  const api = makeClient(fetchFn);
  await assert.rejects(() => api.post('/api/matches/m1/decision', { decision: 'accept' }));
  assert.equal(fetchFn.calls.length, 1);
  assert.equal(fetchFn.calls[0].headers['Idempotency-Key'], UUID());
});

test('显式 idempotencyKey:null 时不带幂等头也不重试', async () => {
  const fetchFn = recorder(() => failure(503, 'UPSTREAM_DB', '数据库暂不可用'));
  const api = makeClient(fetchFn);
  await assert.rejects(() => api.post('/api/feedback', { met: true }, { idempotencyKey: null }));
  assert.equal(fetchFn.calls.length, 1);
  assert.equal(fetchFn.calls[0].headers['Idempotency-Key'], undefined);
});

test('响应头已返回但正文卡住时，仍必须超时释放', async () => {
  const fetchFn = recorder(() => ({ status: 200, text: () => new Promise(() => {}) }));
  const api = makeClient(fetchFn, { timeoutMs: 20 });
  let watchdog;
  const outcome = await Promise.race([
    api.post('/api/onboarding/sessions/s1/messages', {}, { retries: 0 }).then(() => 'resolved', err => err),
    new Promise(resolve => { watchdog = setTimeout(() => resolve('body-still-pending'), 150); })
  ]);
  clearTimeout(watchdog);
  assert.equal(outcome.timeout, true, '90s 计时不能在收到响应头时提前结束');
  assert.equal(outcome.network, true);
});

test('正文中途断开作为网络错误，不当作成功清除用户输入', async () => {
  const api = makeClient(async () => ({ status: 200, text: async () => { throw new TypeError('stream interrupted'); } }));
  await assert.rejects(() => api.post('/api/onboarding/sessions/s1/messages', {}, { retries: 0 }), err => err.code === 'NETWORK' && err.network);
});

test('引导发送与确认：无隐式重复请求，手动重试沿用请求头和业务幂等键', async () => {
  const fetchFn = recorder(() => failure(503, 'UPSTREAM_DB', '稍后再试'));
  const api = createDatingApi(makeClient(fetchFn));
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(() => api.sendMessage('s1', '叫我小林', { clientMessageId: 'message-stable' }));
    await assert.rejects(() => api.confirmOnboarding('s1', { confirmIdempotencyKey: 'confirm-stable', draftVersion: 2 }));
  }
  assert.equal(fetchFn.calls.length, 4);
  assert.deepEqual(fetchFn.calls.map(call => call.headers['Idempotency-Key']), ['message-stable', 'confirm-stable', 'message-stable', 'confirm-stable']);
  assert.equal(fetchFn.calls[0].body, fetchFn.calls[2].body);
  assert.equal(fetchFn.calls[1].body, fetchFn.calls[3].body);
});

/* ---------- 命名接口 ---------- */

test('createDatingApi 收敛路径与 consent 别名（ai_agent → ai_dialogue）', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({})));
  const client = makeClient(fetchFn);
  const api = createDatingApi(client);
  await api.consent('ai_agent', true);
  await api.getMatch('m/1');
  await api.sendMessage('s1', '你好', { clientMessageId: 'c-1' });
  assert.equal(fetchFn.calls[0].url, 'http://api.test/api/consents');
  assert.deepEqual(JSON.parse(fetchFn.calls[0].body), { type: 'ai_dialogue', version: '2026-12-01', granted: true });
  assert.equal(fetchFn.calls[1].url, 'http://api.test/api/matches/m%2F1');
  assert.equal(fetchFn.calls[2].url, 'http://api.test/api/onboarding/sessions/s1/messages');
  assert.deepEqual(JSON.parse(fetchFn.calls[2].body), { clientMessageId: 'c-1', content: '你好', intent: 'self_intro' });
});

test('per-request timeoutMs 真正生效：慢请求按请求级预算，不被客户端默认超时打断', async () => {
  const fetchFn = recorder(() => new Promise(resolve => {
    setTimeout(() => resolve(jsonResponse(200, envelope({ ok: 1 }))), 90);
  }));
  /* 客户端默认 20ms，请求级 400ms：只有请求级预算生效才能成功 */
  const client = makeClient(fetchFn, { timeoutMs: 20 });
  const data = await client.get('/api/home', { timeoutMs: 400 });
  assert.deepEqual(data, { ok: 1 });
});

test('AI 分身对话两个接口用 90s 预算（不被 15s 默认值中断）', async () => {
  const fetchFn = recorder(() => new Promise(resolve => {
    setTimeout(() => resolve(jsonResponse(200, envelope({ message: { id: 'm-1' } }))), 90);
  }));
  const client = makeClient(fetchFn, { timeoutMs: 20 });
  const api = createDatingApi(client);
  const sent = await api.sendMessage('s1', '你好', { clientMessageId: 'c-1' });
  const confirmed = await api.confirmOnboarding('s1', { draftVersion: 1 });
  assert.deepEqual(sent, { message: { id: 'm-1' } });
  assert.deepEqual(confirmed, { message: { id: 'm-1' } });
  assert.equal(fetchFn.calls.length, 2);
});

test('默认 base 为 127.0.0.1:8787（无窗口环境）', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({})));
  const api = createApiClient({ fetch: fetchFn, token: null });
  await api.get('/healthz');
  assert.equal(fetchFn.calls[0].url, 'http://127.0.0.1:8787/healthz');
  assert.equal(fetchFn.calls[0].headers['x-dev-user-id'], undefined);
});

/* ---------- base 覆盖 ---------- */

test('页面参数 ?api= 覆盖产品 API 基址', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({})));
  const api = createApiClient({ fetch: fetchFn, token: null, locationSearch: '?api=http://127.0.0.1:9999/' });
  await api.get('/api/home');
  assert.equal(fetchFn.calls[0].url, 'http://127.0.0.1:9999/api/home');
});

test('?datingApi= 优先于 ?api=', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({})));
  const api = createApiClient({
    fetch: fetchFn,
    token: null,
    locationSearch: '?api=http://127.0.0.1:9998&datingApi=http://127.0.0.1:9999'
  });
  await api.get('/healthz');
  assert.equal(fetchFn.calls[0].url, 'http://127.0.0.1:9999/healthz');
});

/* 回归：?api= 与 window.API_BASE / DATING_API_BASE 若等于 SUPABASE_CONFIG.url，
   必须被过滤并回退默认 127.0.0.1:8787，业务请求绝不能打到 Supabase。 */
test('指向 Supabase 的 ?api= / window 基址都被过滤，回退默认 8787', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({})));
  global.window = {
    SUPABASE_CONFIG: { url: 'http://supabase.local' },
    API_BASE: 'http://supabase.local',
    DATING_API_BASE: 'http://supabase.local/'
  };
  try {
    const api = createApiClient({ fetch: fetchFn, token: null, locationSearch: '?api=http://supabase.local' });
    await api.get('/api/home');
    assert.equal(fetchFn.calls.length, 1);
    assert.equal(new URL(fetchFn.calls[0].url).origin, 'http://127.0.0.1:8787');
    assert.equal(api.base(), 'http://127.0.0.1:8787');
  } finally {
    delete global.window;
  }
});

/* ---------- 空响应 / 其它错误码 / 请求头细节 ---------- */

test('204 空响应返回 null，但仍记录 status/requestId', async () => {
  const fetchFn = recorder(() => jsonResponse(204, undefined, { 'x-request-id': 'rid-204' }));
  const api = makeClient(fetchFn);
  const data = await api.delete('/api/notifications', undefined);
  assert.equal(data, null);
  assert.equal(api.lastMeta().status, 204);
  assert.equal(api.lastMeta().requestId, 'rid-204');
});

test('403 FORBIDDEN：details 与 requestId 透传，4xx 不重试', async () => {
  const fetchFn = recorder(() => failure(403, 'FORBIDDEN', '没有权限', { field: 'gender' }, 'rid-403'));
  const api = makeClient(fetchFn);
  await assert.rejects(() => api.put('/api/profile', { fields: {} }), err => {
    assert.equal(err.code, 'FORBIDDEN');
    assert.equal(err.status, 403);
    assert.deepEqual(err.details, { field: 'gender' });
    assert.equal(err.requestId, 'rid-403');
    return true;
  });
  assert.equal(fetchFn.calls.length, 1);
});

test('429 走退避重试（GET 默认 1 次）；409 与 Retry-After 超预算都不重试', async () => {
  let calls = 0;
  const fetchFn = recorder(request => {
    calls += 1;
    return request.includes('/decision')
      ? failure(409, 'STATE_INVALID', '状态不允许')
      : failure(429, 'RATE_LIMITED', '太频繁', null, 'rid-429');
  });
  const api = makeClient(fetchFn);
  await assert.rejects(() => api.get('/api/home'), err => err.code === 'RATE_LIMITED' && err.status === 429);
  assert.equal(calls, 2, 'GET 429 默认重试 1 次');

  calls = 0;
  await assert.rejects(() => api.get('/api/home', { retries: 0 }), err => err.status === 429);
  assert.equal(calls, 1, 'retries:0 显式关闭退避重试');

  await assert.rejects(() => api.post('/api/matches/m1/decision', { decision: 'accept' }), err => err.code === 'STATE_INVALID');
  assert.equal(calls, 2, 'POST 409 不重试');

  calls = 0;
  const slowFetch = recorder(() => jsonResponse(429, { ok: false, data: null, error: { code: 'RATE_LIMITED' } }, { 'retry-after': '60' }));
  const slowApi = makeClient(slowFetch);
  await assert.rejects(() => slowApi.get('/api/home'), err => err.status === 429);
  assert.equal(slowFetch.calls.length, 1, 'Retry-After 60s 超过退避总预算 5s，不等待直接抛');
});

test('DELETE 带 JSON body、Content-Type 与幂等键（DELETE /api/me）', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({ status: 'deletion_pending' })));
  const api = makeClient(fetchFn);
  await api.delete('/api/me', { confirm: 'DELETE' });
  const call = fetchFn.calls[0];
  assert.equal(call.init.method, 'DELETE');
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.equal(call.headers['Idempotency-Key'], UUID());
  assert.deepEqual(JSON.parse(call.body), { confirm: 'DELETE' });
});

test('每个写请求使用不同的幂等键（同一 key 只用于重试）', async () => {
  let n = 0;
  const nextUuid = () => `22222222-2222-4222-8222-${String(++n).padStart(12, '0')}`;
  const fetchFn = recorder(() => jsonResponse(200, envelope({})));
  const api = makeClient(fetchFn, { uuid: nextUuid });
  await api.post('/api/feedback', { met: true });
  await api.post('/api/feedback', { met: false });
  assert.equal(fetchFn.calls.length, 2);
  assert.notEqual(fetchFn.calls[0].headers['Idempotency-Key'], fetchFn.calls[1].headers['Idempotency-Key']);
});

test('透传 X-Request-Id；响应体无 requestId 时回退到响应头', async () => {
  const fetchFn = recorder(() => jsonResponse(200, { ok: true, data: {} }, { 'x-request-id': 'rid-header' }));
  const api = makeClient(fetchFn);
  await api.get('/api/me', { requestId: '11111111-1111-4111-8111-999999999999' });
  assert.equal(fetchFn.calls[0].headers['X-Request-Id'], '11111111-1111-4111-8111-999999999999');
  assert.equal(api.lastMeta().requestId, 'rid-header');
});

test('statusToCode 覆盖契约里的错误码映射', () => {
  assert.equal(statusToCode(401), 'AUTH_REQUIRED');
  assert.equal(statusToCode(403), 'FORBIDDEN');
  assert.equal(statusToCode(409), 'CONFLICT');
  assert.equal(statusToCode(422), 'VALIDATION_ERROR');
  assert.equal(statusToCode(429), 'RATE_LIMITED');
  assert.equal(statusToCode(502), 'UPSTREAM_LLM');
  assert.equal(statusToCode(503), 'UPSTREAM_DB');
  assert.equal(statusToCode(418), 'VALIDATION_ERROR');
});

test('confirmSignup 调用 /api/auth/confirm-signup 并带 userId', async () => {
  const fetchFn = recorder(() => jsonResponse(200, envelope({ userId: UUID(), confirmed: true })));
  const api = createDatingApi(makeClient(fetchFn));
  const data = await api.confirmSignup(UUID());
  assert.equal(data.confirmed, true);
  assert.equal(fetchFn.calls[0].url, 'http://api.test/api/auth/confirm-signup');
  assert.equal(fetchFn.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(fetchFn.calls[0].body), { userId: UUID() });
});

