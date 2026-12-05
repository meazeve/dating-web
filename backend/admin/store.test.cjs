'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createStore, NotAvailableError, RpcError } = require('./store.cjs');
const { loadContract } = require('./contract.cjs');

const SECRET = 'test-service-role-key';
const ANON = 'test-anon-key';
const USER_TOKEN = 'user-access-token';

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function createStoreFor(baseUrl, env = {}) {
  return createStore({
    supabaseUrl: baseUrl,
    secretKey: SECRET,
    anonKey: ANON,
    contract: loadContract(env),
  });
}

function jsonHandler(responder) {
  return (req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      responder({ req, res, body: body ? JSON.parse(body) : null });
    });
  };
}

test('登录时的角色查询走 service_role，并带"未撤销"过滤', async () => {
  let seen = null;
  await withServer(jsonHandler(({ req, res }) => {
    seen = { url: req.url, apikey: req.headers.apikey, auth: req.headers.authorization };
    res.end(JSON.stringify([{ role: 'ops' }, { role: 'support' }]));
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    const roles = await store.roles.listForUser('11111111-1111-4111-8111-111111111111');
    assert.deepEqual(roles, ['ops', 'support']);
  });
  assert.equal(seen.apikey, SECRET);
  assert.equal(seen.auth, `Bearer ${SECRET}`);
  assert.match(seen.url, /^\/rest\/v1\/admin_roles\?/);
  assert.match(seen.url, /revoked_at=is\.null/);
  assert.match(seen.url, /user_id=eq\.11111111/);
});

test('业务 RPC 用管理员本人的 access_token + anon apikey（不用 service_role）', async () => {
  const seen = [];
  await withServer(jsonHandler(({ req, res, body }) => {
    seen.push({
      url: req.url,
      apikey: req.headers.apikey,
      auth: req.headers.authorization,
      body,
    });
    res.end('[]');
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    await store.tickets.list(USER_TOKEN, { status: 'open', limit: 20 });
    await store.tickets.detail(USER_TOKEN, 't1');
    await store.tickets.reply(USER_TOKEN, { ticketId: 't1', body: 'hi', status: 'in_progress', priority: 'high' });
    await store.roles.list(USER_TOKEN);
    await store.roles.grant(USER_TOKEN, { userId: 'u1', role: 'ops', reason: '入职' });
    await store.roles.revoke(USER_TOKEN, { userId: 'u1', role: 'ops', reason: '离职' });
    await store.bans.list(USER_TOKEN);
    await store.bans.ban(USER_TOKEN, { userId: 'u1', reason: '垃圾', expiresAt: null });
    await store.bans.unban(USER_TOKEN, { userId: 'u1', reason: '申诉通过' });
    await store.modelConfig.get(USER_TOKEN);
    await store.modelConfig.set(USER_TOKEN, {
      purpose: 'extract', provider: 'zhipu', model: 'glm-4-flash',
      params: { temperature: 0.2 }, isActive: true, budgetCny: 10, reason: '调参',
    });
    await store.usage.summary(USER_TOKEN, { from: 'a', to: 'b' });
    await store.usage.exportRows(USER_TOKEN, { from: 'a', to: 'b', limit: 100 });
    await store.audit.query(USER_TOKEN, { limit: 50, action: 'role_grant' });
  });

  assert.equal(seen.length, 14);
  for (const entry of seen) {
    assert.equal(entry.apikey, ANON, entry.url);
    assert.equal(entry.auth, `Bearer ${USER_TOKEN}`, entry.url);
    assert.match(entry.url, /^\/rest\/v1\/rpc\/p3_/);
  }
  const paths = seen.map(entry => entry.url);
  for (const name of [
    'p3_support_list_tickets', 'p3_support_ticket_detail', 'p3_support_reply',
    'p3_list_roles', 'p3_grant_role', 'p3_revoke_role',
    'p3_list_bans', 'p3_ban_user', 'p3_unban_user',
    'p3_get_model_config', 'p3_set_model_config',
    'p3_llm_usage_summary', 'p3_export_llm_usage', 'p3_audit_query',
  ]) {
    assert.ok(paths.includes(`/rest/v1/rpc/${name}`), `缺少 ${name}`);
  }
  // 参数名必须是数据库里的 p_ 前缀。
  const grant = seen.find(entry => entry.url.includes('p3_grant_role'));
  assert.deepEqual(grant.body, { p_user_id: 'u1', p_role: 'ops', p_reason: '入职' });
  const reply = seen.find(entry => entry.url.includes('p3_support_reply'));
  assert.deepEqual(reply.body, {
    p_ticket_id: 't1', p_body: 'hi', p_new_status: 'in_progress', p_priority: 'high',
  });
  const setConfig = seen.find(entry => entry.url.includes('p3_set_model_config'));
  assert.equal(setConfig.body.p_reason, '调参');
  assert.equal(setConfig.body.p_budget_cny, 10);
  assert.equal(setConfig.body.p_is_active, true);
});

test('没有 access_token 时不发请求，直接判会话过期', async () => {
  let called = false;
  await withServer(jsonHandler(({ res }) => { called = true; res.end('[]'); }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    await assert.rejects(() => store.tickets.list(null, {}), error => {
      assert.ok(error instanceof RpcError);
      assert.equal(error.kind, 'token_expired');
      return true;
    });
  });
  assert.equal(called, false);
});

test('数据库错误码映射为粗粒度 kind，且不透传 PG 消息', async () => {
  const cases = [
    [403, '42501', 'forbidden'],
    [400, '22023', 'bad_request'],
    [404, 'P0002', 'not_found'],
    [401, 'PGRST301', 'token_expired'],
  ];
  for (const [status, code, kind] of cases) {
    await withServer(jsonHandler(({ res }) => {
      res.statusCode = status;
      res.end(JSON.stringify({ code, message: '缺少角色：ops/super_admin', hint: 'internal hint', details: 'x' }));
    }), async baseUrl => {
      const store = createStoreFor(baseUrl);
      await assert.rejects(() => store.roles.list(USER_TOKEN), error => {
        assert.ok(error instanceof RpcError);
        assert.equal(error.kind, kind, code);
        assert.equal(error.message.includes('缺少角色'), false);
        assert.equal(error.message.includes('internal hint'), false);
        return true;
      });
    });
  }
});

test('表 / 函数不存在时抛 NotAvailableError，而不是返回空数组', async () => {
  for (const [status, code] of [[404, '42P01'], [404, 'PGRST202'], [400, '42703'], [400, 'PGRST205']]) {
    await withServer(jsonHandler(({ res }) => {
      res.statusCode = status;
      res.end(JSON.stringify({ code, message: 'relation does not exist' }));
    }), async baseUrl => {
      const store = createStoreFor(baseUrl);
      await assert.rejects(() => store.usage.summary(USER_TOKEN, { from: 'a', to: 'b' }), error => {
        assert.ok(error instanceof NotAvailableError, code);
        assert.equal(error.component, 'p3_llm_usage_summary');
        return true;
      });
    });
  }
});

test('其他错误不会被误判为"未接入"', async () => {
  await withServer(jsonHandler(({ res }) => {
    res.statusCode = 500;
    res.end(JSON.stringify({ code: 'XX000', message: 'boom' }));
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    await assert.rejects(() => store.audit.query(USER_TOKEN, { limit: 1 }), error => {
      assert.ok(error instanceof RpcError);
      assert.equal(error.kind, 'internal');
      return true;
    });
  });
});

test('网络不可达时归为 internal，不泄露地址', async () => {
  const store = createStore({
    supabaseUrl: 'http://127.0.0.1:1',
    secretKey: SECRET,
    anonKey: ANON,
    contract: loadContract({}),
  });
  await assert.rejects(() => store.roles.listForUser('u1'), error => {
    assert.ok(error instanceof RpcError);
    assert.equal(error.kind, 'internal');
    assert.equal(error.message.includes('127.0.0.1'), false);
    return true;
  });
});

test('事件审计 RPC 未配置时不发请求；默认配置下调用 p3_audit_event', async () => {
  let called = false;
  await withServer(jsonHandler(({ res }) => { called = true; res.end('{}'); }), async baseUrl => {
    const store = createStoreFor(baseUrl, { ADMIN_AUDIT_EVENT_RPC: '' });
    assert.equal(await store.audit.recordEvent({ p_action: 'login_failed' }), false);
  });
  assert.equal(called, false);

  let seen = null;
  await withServer(jsonHandler(({ req, res, body }) => {
    seen = { url: req.url, apikey: req.headers.apikey, body };
    res.end('{}');
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    assert.equal(await store.audit.recordEvent({ p_action: 'login_failed', p_phase: 'result' }), true);
  });
  assert.equal(seen.url, '/rest/v1/rpc/p3_audit_event');
  // 必须用 service_role：该 RPC 内部校验 auth.role() = 'service_role'。
  assert.equal(seen.apikey, SECRET);
  assert.equal(seen.body.p_action, 'login_failed');
  assert.equal(seen.body.p_phase, 'result');
});

test('事件审计 RPC 不存在时退回 false（不抛错）', async () => {
  await withServer(jsonHandler(({ res }) => {
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 'PGRST202' }));
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    assert.equal(await store.audit.recordEvent({ p_action: 'login_failed' }), false);
  });
});

test('审计两个入口：全量 p3_audit_query 与只看自己 p3_audit_query_self', async () => {
  const seen = [];
  await withServer(jsonHandler(({ req, res, body }) => {
    seen.push({ url: req.url, auth: req.headers.authorization, body });
    res.end('[]');
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    await store.audit.query(USER_TOKEN, { limit: 50, action: 'role_grant' });
    await store.audit.querySelf(USER_TOKEN, { limit: 20, action: null });
  });
  assert.equal(seen[0].url, '/rest/v1/rpc/p3_audit_query');
  assert.deepEqual(seen[0].body, { p_limit: 50, p_action: 'role_grant' });
  assert.equal(seen[1].url, '/rest/v1/rpc/p3_audit_query_self');
  assert.deepEqual(seen[1].body, { p_limit: 20, p_action: null });
  // 两个入口都用管理员本人的 JWT；querySelf 的签名里没有 actor 参数，无法伪造他人。
  for (const entry of seen) assert.equal(entry.auth, `Bearer ${USER_TOKEN}`);
  assert.equal('p_actor_id' in seen[1].body, false);
});

test('运维用户快照走 p3_ops_user_snapshot（管理员 JWT）', async () => {
  let seen = null;
  await withServer(jsonHandler(({ req, res, body }) => {
    seen = { url: req.url, apikey: req.headers.apikey, auth: req.headers.authorization, body };
    res.end(JSON.stringify({ user_id: 'u1', email: 'a@b.com', profile: {}, banned: false, ban: null }));
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    const snapshot = await store.users.snapshot(USER_TOKEN, 'u1');
    assert.equal(snapshot.user_id, 'u1');
  });
  assert.equal(seen.url, '/rest/v1/rpc/p3_ops_user_snapshot');
  assert.equal(seen.apikey, ANON);
  assert.equal(seen.auth, `Bearer ${USER_TOKEN}`);
  assert.deepEqual(seen.body, { p_user_id: 'u1' });
});

test('用户列表走 Supabase Auth Admin API（service_role）', async () => {
  let seen = null;
  await withServer(jsonHandler(({ req, res }) => {
    seen = { url: req.url, apikey: req.headers.apikey };
    res.end(JSON.stringify({ users: [{ id: 'u1' }], total: 1 }));
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    const result = await store.users.list(2, 20);
    assert.equal(result.total, 1);
    assert.equal(result.users[0].id, 'u1');
  });
  assert.equal(seen.apikey, SECRET);
  assert.match(seen.url, /^\/auth\/v1\/admin\/users\?page=2&per_page=20$/);
});

test('平台 ID 走 service_role 只读 mvp_app_user：批量映射 + 反查；未迁移时优雅降级', async () => {
  const seen = [];
  await withServer(jsonHandler(({ req, res }) => {
    seen.push({ url: req.url, apikey: req.headers.apikey });
    if (decodeURIComponent(req.url).includes('platform_id=eq.')) {
      res.end(JSON.stringify([{ user_id: 'u1', platform_id: 'LP-000042' }]));
    } else {
      res.end(JSON.stringify([
        { user_id: 'u1', platform_id: 'LP-000042' },
        { user_id: 'u2', platform_id: null },
      ]));
    }
  }), async baseUrl => {
    const store = createStoreFor(baseUrl);
    // 批量映射：null 被过滤，platform_id 为 null 的行如实保留 null。
    const map = await store.users.platformIds(['u1', 'u2', null]);
    assert.deepEqual(map, { u1: 'LP-000042', u2: null });
    // 空列表不发请求。
    assert.deepEqual(await store.users.platformIds([]), {});
    // 反查：platform_id 唯一，最多一条。
    const found = await store.users.findByPlatformId('LP-000042');
    assert.deepEqual(found, { user_id: 'u1', platform_id: 'LP-000042' });
    // 空输入不发请求。
    assert.equal(await store.users.findByPlatformId('  '), null);
  });
  assert.equal(seen.length, 2);
  for (const entry of seen) assert.equal(entry.apikey, SECRET);
  const first = decodeURIComponent(seen[0].url);
  assert.match(first, /^\/rest\/v1\/mvp_app_user\?/);
  assert.ok(first.includes('select=user_id,platform_id'));
  assert.ok(first.includes('user_id=in.(u1,u2)'));
  const second = decodeURIComponent(seen[1].url);
  assert.ok(second.includes('platform_id=eq.LP-000042'));
  assert.ok(second.includes('limit=1'));

  // 表/列未迁移（NotAvailableError）→ 空映射 / null，绝不抛错拖垮 admin 页面。
  for (const [status, code] of [[404, '42P01'], [400, '42703']]) {
    await withServer(jsonHandler(({ res }) => {
      res.statusCode = status;
      res.end(JSON.stringify({ code, message: 'column platform_id does not exist' }));
    }), async baseUrl => {
      const store = createStoreFor(baseUrl);
      assert.deepEqual(await store.users.platformIds(['u1']), {});
      assert.equal(await store.users.findByPlatformId('LP-000042'), null);
    });
  }
});
