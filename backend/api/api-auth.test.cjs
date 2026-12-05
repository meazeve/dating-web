'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  startApi,
  withApi,
  createFakeAuth,
  silentLogger
} = require('./test-support/harness.cjs');
const { createApp } = require('./app.cjs');
const { createMemoryRepositories } = require('./dev/memory-repositories.cjs');
const { createAuthVerifier } = require('../auth/index.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('GET /healthz 无认证、包络正确、不含敏感信息', async () => {
  await withApi({}, async api => {
    const res = await api.request('GET', '/healthz');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.error, null);
    assert.ok(UUID_RE.test(res.body.requestId));
    assert.equal(res.body.data.driver, 'memory');
    assert.equal(res.body.data.dependencies.llm, 'not_configured');
    assert.equal(res.headers.get('cache-control'), null);
    assert.doesNotMatch(res.text, /service_role|anon_key|password/i);
  });
});

test('无凭证：受保护接口 401 AUTH_REQUIRED', async () => {
  await withApi({}, async api => {
    for (const path of ['/api/me', '/api/profile', '/api/home', '/api/notifications']) {
      const res = await api.request('GET', path);
      assert.equal(res.status, 401, path);
      assert.equal(res.body.error.code, 'AUTH_REQUIRED');
      assert.equal(res.body.data, null);
    }
  });
});

test('Bearer token 校验：有效 200，无效 401 AUTH_INVALID', async () => {
  const auth = createFakeAuth({ userIds: [USER_A], token: 'good-token' });
  await withApi({ auth, allowDevAuth: false }, async api => {
    let res = await api.request('GET', '/api/me', { token: 'good-token' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.id, USER_A);
    assert.equal(res.body.data.email, 'user@example.com');
    // 人类可读平台 ID（LP-######）：H5「我的」页展示、客服口头定位用。
    assert.match(res.body.data.platformId, /^LP-\d{6}$/);

    res = await api.request('GET', '/api/me', { token: 'bad-token' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'AUTH_INVALID');
  });
});

test('dev auth 开关：关闭时 x-dev-user-id 被忽略', async () => {
  await withApi({ allowDevAuth: false }, async api => {
    const res = await api.request('GET', '/api/me', { user: USER_A });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'AUTH_REQUIRED');
  });
});

test('dev auth 在 production 下永不可用', async () => {
  await withApi({ allowDevAuth: true, nodeEnv: 'production' }, async api => {
    const res = await api.request('GET', '/api/me', { user: USER_A });
    assert.equal(res.status, 401);
  });
});

test('dev auth：非 UUID 的 x-dev-user-id 返回 AUTH_INVALID', async () => {
  await withApi({}, async api => {
    const res = await api.request('GET', '/api/me', { user: 'not-a-uuid' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'AUTH_INVALID');
  });
});

test('角色来自仓储：user 访问 admin 路由 403；ops/admin 允许', async () => {
  const ADMIN = crypto.randomUUID();
  const OPS = crypto.randomUUID();
  await withApi({}, async api => {
    await api.repos.users.ensureUser({ userId: USER_A, email: null });
    await api.repos.users.ensureUser({ userId: ADMIN, email: null });
    await api.repos.users.ensureUser({ userId: OPS, email: null });
    await api.repos.users.setRole({ userId: ADMIN, role: 'admin' });
    await api.repos.users.setRole({ userId: OPS, role: 'ops' });

    let res = await api.request('GET', '/api/admin/reviews', { user: USER_A });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');

    res = await api.request('GET', '/api/admin/reviews', { user: OPS });
    assert.equal(res.status, 200);

    res = await api.request('GET', '/api/admin/reports', { user: ADMIN });
    assert.equal(res.status, 200);
  });
});

test('挂起用户：除 /api/me 外 403', async () => {
  await withApi({}, async api => {
    await api.repos.users.ensureUser({ userId: USER_A, email: null });
    await api.repos.safety.createBan({
      userId: USER_A,
      scope: 'login',
      reason: 'test',
      startsAt: new Date().toISOString(),
      endsAt: null,
      actorId: USER_A
    });
    await api.repos.users.setStatus({ userId: USER_A, status: 'suspended' });

    let res = await api.request('GET', '/api/home', { user: USER_A });
    assert.equal(res.status, 403);

    res = await api.request('GET', '/api/me', { user: USER_A });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'suspended');
  });
});

test('路径参数只接受 UUID；未知路径 404；错误方法 405', async () => {
  await withApi({}, async api => {
    let res = await api.request('GET', '/api/matches/current', { user: USER_A });
    assert.equal(res.status, 200);

    res = await api.request('GET', '/api/matches/not-a-uuid', { user: USER_A });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');

    res = await api.request('PATCH', '/api/me', { user: USER_A });
    assert.equal(res.status, 405);
    assert.equal(res.body.error.code, 'METHOD_NOT_ALLOWED');

    res = await api.request('GET', '/api/unknown', { user: USER_A });
    assert.equal(res.status, 404);
  });
});

test('X-Request-Id：合法 UUID 复用，非法则服务端生成', async () => {
  await withApi({}, async api => {
    const provided = crypto.randomUUID();
    let res = await api.request('GET', '/healthz', { headers: { 'x-request-id': provided } });
    assert.equal(res.headers.get('x-request-id'), provided);
    assert.equal(res.body.requestId, provided);

    res = await api.request('GET', '/healthz', { headers: { 'x-request-id': 'not-a-uuid' } });
    assert.notEqual(res.headers.get('x-request-id'), 'not-a-uuid');
    assert.ok(UUID_RE.test(res.headers.get('x-request-id')));
  });
});

test('CORS：预检 204；白名单来源回显；非白名单 403', async () => {
  await withApi({}, async api => {
    let res = await api.request('OPTIONS', '/api/me', {
      headers: {
        origin: 'http://127.0.0.1:8000',
        'access-control-request-method': 'GET'
      }
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8000');
    assert.match(res.headers.get('access-control-allow-headers'), /Idempotency-Key/);

    res = await api.request('GET', '/healthz', { headers: { origin: 'http://127.0.0.1:8000' } });
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8000');

    res = await api.request('GET', '/healthz', { headers: { origin: 'http://evil.example' } });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
  });
});

test('请求体上限 64 KiB → 413；非 JSON 写请求 → 422', async () => {
  await withApi({}, async api => {
    let res = await api.request('POST', '/api/consents', {
      user: USER_A,
      rawBody: JSON.stringify({ type: 'terms', version: 'v1', granted: true, pad: 'x'.repeat(70000) }),
      headers: { 'content-type': 'application/json' }
    });
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');

    res = await api.request('POST', '/api/consents', {
      user: USER_A,
      rawBody: JSON.stringify({ type: 'terms', version: 'v1', granted: true })
    });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  });
});

test('认证失败按 IP 限流：超过阈值 429', async () => {
  const auth = {
    configured: true,
    devAuthEnabled: false,
    async verify() {
      return { ok: false, code: 'AUTH_INVALID', message: 'bad' };
    }
  };
  await withApi({
    auth,
    rateLimits: { AUTH_FAILURE_IP: { limit: 2, windowMs: 60_000 } }
  }, async api => {
    let res = await api.request('GET', '/api/me', { headers: { authorization: 'Bearer bad' } });
    assert.equal(res.status, 401);
    res = await api.request('GET', '/api/me', { headers: { authorization: 'Bearer bad' } });
    assert.equal(res.status, 401);
    res = await api.request('GET', '/api/me', { headers: { authorization: 'Bearer bad' } });
    assert.equal(res.status, 429);
    assert.equal(res.body.error.code, 'RATE_LIMITED');
  });
});

test('createApp 缺少 repos 时直接报错（防止半可用启动）', () => {
  assert.throws(() => createApp({ repos: null }), /repos/);
});

test('auth verifier：未配置 Supabase 时 Bearer 返回 AUTH_INVALID，dev 头严格限定回环', async () => {
  const verifier = createAuthVerifier({
    supabaseUrl: undefined,
    anonKey: undefined,
    allowDevAuth: true,
    nodeEnv: 'test',
    logger: silentLogger
  });
  let result = await verifier.verify({
    headers: { authorization: 'Bearer abc' },
    remoteAddress: '127.0.0.1'
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'AUTH_INVALID');

  result = await verifier.verify({
    headers: { 'x-dev-user-id': USER_A },
    remoteAddress: '10.0.0.5'
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'AUTH_REQUIRED');

  result = await verifier.verify({
    headers: { 'x-dev-user-id': USER_A, 'x-dev-role': 'admin' },
    remoteAddress: '::1'
  });
  assert.equal(result.ok, true);
  assert.equal(result.user.devRole, 'admin');
});

test('server 启动自检：production + ALLOW_DEV_AUTH=1 拒绝启动', () => {
  const { buildDependencies } = require('./server.cjs');
  assert.throws(
    () => buildDependencies({ NODE_ENV: 'production', ALLOW_DEV_AUTH: '1' }, { logger: silentLogger }),
    /ALLOW_DEV_AUTH/
  );
});

test('server 启动自检：supabase driver 缺 service role 拒绝启动', () => {
  const { buildDependencies } = require('./server.cjs');
  assert.throws(
    () => buildDependencies({ REPOSITORY_DRIVER: 'supabase', SUPABASE_URL: 'http://127.0.0.1:54321' }, {
      logger: silentLogger
    }),
    /SUPABASE_SERVICE_ROLE_KEY/
  );
});

test('memory repos 可独立构造（不依赖 Lane A）', async () => {
  const repos = createMemoryRepositories();
  const user = await repos.users.ensureUser({ userId: USER_A, email: null });
  assert.equal(user.role, 'user');
  assert.equal(user.status, 'active');
});
