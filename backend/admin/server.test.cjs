'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminServer } = require('./server.cjs');
const { makeConfig, createFakeStore, createFakeAuthClient, createFakeLlm, IDS, TICKETS } = require('./test-helpers.cjs');

async function start(options = {}) {
  const config = makeConfig(options.config);
  const store = options.store || createFakeStore();
  const server = createAdminServer({
    config,
    store,
    authClient: options.authClient || createFakeAuthClient(options.auth),
    llm: options.llm || createFakeLlm(options.llmOptions),
    log: options.log || (() => {}),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    store,
    config,
    origin,
    ops: `${origin}/${config.opsPath}`,
    support: `${origin}/${config.supportPath}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function call(url, { method = 'GET', cookie, csrf, body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: response.status, headers: response.headers, text, data };
}

async function login(base, email, password = 'correct-password') {
  const response = await call(`${base}/api/login`, { method: 'POST', body: { email, password } });
  const setCookie = response.headers.get('set-cookie') || '';
  return {
    status: response.status,
    cookie: setCookie ? setCookie.split(';')[0] : '',
    rawCookie: setCookie,
    csrf: response.data && response.data.csrf_token,
    text: response.text,
    data: response.data,
  };
}

// ---------------------------------------------------------------- 入口与登录

test('猜不到路径就是 404，响应里没有任何关于后台存在的线索', async t => {
  const ctx = await start();
  t.after(ctx.close);
  for (const path of ['/', '/admin', '/ops', '/support', `/${ctx.config.opsPath}x`, `/${ctx.config.opsPath}/nope`]) {
    const response = await call(`${ctx.origin}${path}`);
    assert.equal(response.status, 404, path);
    assert.equal(response.text, '{"error":"not_found"}');
    assert.equal(response.text.includes(ctx.config.opsPath), false);
    assert.equal(response.text.includes(ctx.config.supportPath), false);
  }
});

test('未登录访问任何接口都被拒（401），且不下发会话 cookie', async t => {
  const ctx = await start();
  t.after(ctx.close);
  for (const base of [ctx.ops, ctx.support]) {
    for (const path of ['/api/session', '/api/usage', '/api/tickets', '/api/users', '/api/audit', '/api/roles', '/api/bans']) {
      const response = await call(`${base}${path}`);
      assert.equal(response.status, 401, `${path}`);
      assert.equal(response.data.error, 'unauthenticated');
      assert.equal(response.headers.get('set-cookie'), null);
    }
  }
});

test('登录成功但没有角色：403，且不创建会话', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const result = await login(ctx.ops, 'nobody@example.com');
  assert.equal(result.status, 403);
  assert.equal(result.data.error, 'forbidden');
  assert.equal(result.cookie, '');
  const event = ctx.store.state.events.find(row => row.p_action === 'login_denied');
  assert.ok(event, '应记录 login_denied 事件');
  assert.equal(event.p_detail.user_id, IDS.NOBODY_ID);
  assert.equal((await call(`${ctx.ops}/api/session`)).status, 401);
});

test('密码错误返回 401，不区分账号是否存在，并留痕（不含密码）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const wrong = await login(ctx.ops, 'ops@example.com', 'nope');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.message, '邮箱或密码错误');
  const unknown = await login(ctx.ops, 'ghost@example.com', 'nope');
  assert.equal(unknown.status, 401);
  assert.equal(unknown.data.message, wrong.data.message);
  assert.equal(ctx.store.state.events.filter(row => row.p_action === 'login_failed').length, 2);
  assert.equal(JSON.stringify(ctx.store.state.events).includes('nope'), false);
});

test('角色表未接入时登录被拒（503），不会放行', async t => {
  const ctx = await start({ store: createFakeStore({ missing: ['roles'] }) });
  t.after(ctx.close);
  const result = await login(ctx.ops, 'ops@example.com');
  assert.equal(result.status, 503);
  assert.equal(result.data.error, 'not_connected');
  assert.equal(result.data.component, 'roles');
  assert.equal(result.cookie, '');
});

test('登录成功：HttpOnly + SameSite + 路径限定 cookie，access_token 不下发', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const result = await login(ctx.ops, 'ops@example.com');
  assert.equal(result.status, 200);
  assert.match(result.rawCookie, /HttpOnly/);
  assert.match(result.rawCookie, /SameSite=Strict/);
  assert.match(result.rawCookie, new RegExp(`Path=/${ctx.config.opsPath}`));
  assert.equal(result.text.includes('token-for-'), false);
  const session = await call(`${ctx.ops}/api/session`, { cookie: result.cookie });
  assert.equal(session.status, 200);
  assert.equal(session.data.role, 'ops');
  assert.ok(session.data.csrf_token);
  assert.equal(session.text.includes('token-for-'), false);
});

// ---------------------------------------------------------------- 权限边界

test('客服权限边界：只能碰工单；模型配置/用量/导出/角色/封禁/审计/用户全部 403', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const result = await login(ctx.support, 'support@example.com');
  assert.equal(result.status, 200);

  for (const [method, path] of [['GET', '/api/tickets'], ['GET', `/api/tickets/${TICKETS.OPEN}`], ['GET', '/api/session']]) {
    const response = await call(`${ctx.support}${path}`, { method, cookie: result.cookie });
    assert.equal(response.status, 200, `${method} ${path}`);
  }

  const denied = [
    ['GET', '/api/model-config'],
    ['POST', '/api/model-config'],
    ['GET', '/api/usage'],
    ['GET', '/api/usage/export.csv'],
    ['GET', '/api/roles'],
    ['POST', '/api/roles/grant'],
    ['POST', '/api/roles/revoke'],
    ['GET', '/api/bans'],
    ['POST', '/api/bans/ban'],
    ['POST', '/api/bans/unban'],
    ['GET', '/api/audit'],
    ['GET', '/api/users'],
    ['GET', `/api/users/${IDS.END_USER_ID}`],
  ];
  for (const [method, path] of denied) {
    const response = await call(`${ctx.support}${path}`, {
      method,
      cookie: result.cookie,
      csrf: result.csrf,
      body: method === 'POST'
        ? { user_id: IDS.NOBODY_ID, role: 'ops', reason: 'x', purpose: 'extract', provider: 'p', model: 'm' }
        : undefined,
    });
    assert.equal(response.status, 403, `${method} ${path} 应被拒绝`);
    assert.equal(response.data.error, 'forbidden');
  }
  assert.ok(ctx.store.state.events.some(row => row.p_action === 'authz_denied'));
  // 角色表、封禁表、模型配置都没被改动。
  assert.equal(ctx.store.state.roles.length, 3);
  assert.equal(ctx.store.state.bans.length, 0);
  assert.equal(ctx.store.state.modelConfig.length, 1);
});

test('客服拿着自己的会话打运维后台：403', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const result = await login(ctx.support, 'support@example.com');
  assert.equal(result.status, 200);
  const response = await call(`${ctx.ops}/api/usage`, { cookie: result.cookie });
  assert.equal(response.status, 403);
  assert.equal(response.data.error, 'forbidden');
});

test('运维打客服后台：403（数据库层工单 RPC 不给 ops）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.support}/api/tickets`, { cookie: ops.cookie });
  assert.equal(response.status, 403);
  assert.equal(response.data.error, 'forbidden');
});

test('运维不能改角色、不能读审计；超管可以', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  assert.equal((await call(`${ctx.ops}/api/roles`, { cookie: ops.cookie })).status, 200, 'ops 可读角色表');
  assert.equal((await call(`${ctx.ops}/api/audit`, { cookie: ops.cookie })).status, 403, 'ops 不可读审计');
  const opsGrant = await call(`${ctx.ops}/api/roles/grant`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { user_id: IDS.NOBODY_ID, role: 'ops', reason: '试试' },
  });
  assert.equal(opsGrant.status, 403);

  const sup = await login(ctx.ops, 'super@example.com');
  const grant = await call(`${ctx.ops}/api/roles/grant`, {
    method: 'POST', cookie: sup.cookie, csrf: sup.csrf,
    body: { user_id: IDS.NOBODY_ID, role: 'ops', reason: '新同事入职' },
  });
  assert.equal(grant.status, 200);
  // 审计由数据库 RPC 写入。
  const auditRow = ctx.store.state.audit.find(row => row.action === 'role_grant');
  assert.ok(auditRow, '应写 role_grant 审计');
  assert.equal(auditRow.actor_role, 'super_admin');
  assert.equal(auditRow.reason, '新同事入职');
  assert.equal(auditRow.target_id, `${IDS.NOBODY_ID}/ops`);

  const audit = await call(`${ctx.ops}/api/audit`, { cookie: sup.cookie });
  assert.equal(audit.status, 200);
  assert.ok(audit.data.entries.some(row => row.action === 'role_grant'));
});

test('角色变更必须填原因，且禁止改自己的角色', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const sup = await login(ctx.ops, 'super@example.com');

  const noReason = await call(`${ctx.ops}/api/roles/grant`, {
    method: 'POST', cookie: sup.cookie, csrf: sup.csrf,
    body: { user_id: IDS.NOBODY_ID, role: 'ops' },
  });
  assert.equal(noReason.status, 400);

  const badRole = await call(`${ctx.ops}/api/roles/grant`, {
    method: 'POST', cookie: sup.cookie, csrf: sup.csrf,
    body: { user_id: IDS.NOBODY_ID, role: 'root', reason: 'x' },
  });
  assert.equal(badRole.status, 400);

  const badId = await call(`${ctx.ops}/api/roles/grant`, {
    method: 'POST', cookie: sup.cookie, csrf: sup.csrf,
    body: { user_id: 'not-a-uuid', role: 'ops', reason: 'x' },
  });
  assert.equal(badId.status, 400);

  const self = await call(`${ctx.ops}/api/roles/revoke`, {
    method: 'POST', cookie: sup.cookie, csrf: sup.csrf,
    body: { user_id: IDS.SUPER_ID, role: 'super_admin', reason: 'x' },
  });
  assert.equal(self.status, 400);
  assert.equal(self.data.error, 'self_lockout');
  assert.equal(ctx.store.state.roles.length, 3);
});

test('封禁 / 解封：ops 可用，必须填原因，数据库写 user_ban / user_unban 审计', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const noReason = await call(`${ctx.ops}/api/bans/ban`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf, body: { user_id: IDS.END_USER_ID },
  });
  assert.equal(noReason.status, 400);

  const ban = await call(`${ctx.ops}/api/bans/ban`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { user_id: IDS.END_USER_ID, reason: '垃圾账号', expires_at: '2026-12-31T00:00:00.000Z' },
  });
  assert.equal(ban.status, 200);
  assert.equal(ctx.store.state.bans.length, 1);
  assert.ok(ctx.store.state.audit.some(row => row.action === 'user_ban'));

  const unban = await call(`${ctx.ops}/api/bans/unban`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { user_id: IDS.END_USER_ID, reason: '已申诉通过' },
  });
  assert.equal(unban.status, 200);
  assert.ok(ctx.store.state.audit.some(row => row.action === 'user_unban'));

  const list = await call(`${ctx.ops}/api/bans`, { cookie: ops.cookie });
  assert.equal(list.status, 200);
  assert.equal(list.data.bans.length, 1);
});

// ---------------------------------------------------------------- 用量与模型配置

test('运维可以看用量与成本；预算未封顶，未计价调用单独计数', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/usage?days=365`, { cookie: ops.cookie });
  assert.equal(response.status, 200);
  assert.equal(response.data.totals.calls, 2);
  assert.equal(response.data.totals.succeeded, 1);
  assert.equal(response.data.totals.failed, 1);
  assert.equal(response.data.totals.total_tokens, 360);
  // 第二条 cost_cny 为 null（未计价），不能当成 0 冒充免费。
  assert.ok(Math.abs(response.data.totals.cost_cny - 0.01) < 1e-9);
  assert.equal(response.data.totals.unpriced_calls, 1);
  assert.equal(response.data.budget.capped, false);
  assert.equal(response.data.by_purpose_model.length, 2);
  // 口径说明必须随响应给出，否则操作者会把 cost_cny=0 当成"免费"。
  assert.match(response.data.cost_precision_note, /numeric\(18,\s*10\)/);
  assert.match(response.data.unpriced_note, /cost_cny 为 null/);
  // error_kind：只有 6 种会落库，另 3 种恒为 0，看板不许为它们建指标。
  assert.equal(response.data.error_kinds_note.recorded.length, 6);
  assert.deepEqual(
    response.data.error_kinds_note.never_recorded.sort(),
    ['budget_exceeded', 'config', 'unknown_model']
  );
  for (const kind of response.data.error_kinds_note.never_recorded) {
    assert.equal(response.data.error_kinds_note.recorded.includes(kind), false, kind);
  }

  const csv = await call(`${ctx.ops}/api/usage/export.csv?days=365`, { cookie: ops.cookie });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  // 表头必须与 p3_export_llm_usage 的字段一致。
  assert.match(csv.text, /^created_at,request_id,user_id,purpose,provider,model,endpoint,/);
  assert.match(csv.text, /error_kind/);
  assert.match(csv.text, /attempts/);
  assert.equal(csv.text.includes('error_code'), false);
  // 导出必须在数据库侧留 data_export 审计。
  assert.ok(ctx.store.state.audit.some(row => row.action === 'data_export'));

  const bad = await call(`${ctx.ops}/api/usage?days=0`, { cookie: ops.cookie });
  assert.equal(bad.status, 400);
});

test('用量表未接入时返回"未接入"，不返回假数据', async t => {
  const ctx = await start({ store: createFakeStore({ missing: ['usage'] }) });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/usage`, { cookie: ops.cookie });
  assert.equal(response.status, 503);
  assert.equal(response.data.error, 'not_connected');
  assert.equal(response.data.totals, undefined);
});

test('模型配置：可读可写，写入必须带原因，数据库写 model_config_change 审计', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');

  const view = await call(`${ctx.ops}/api/model-config`, { cookie: ops.cookie });
  assert.equal(view.status, 200);
  assert.equal(view.data.configs.length, 1);
  assert.equal(view.data.configs[0].model, 'glm-4-flash');
  // 数据库里的启用配置被映射成 llm 层 override，并反映到实际生效快照。
  assert.equal(view.data.overrides.applied, true);
  assert.deepEqual(view.data.overrides.value, {
    routes: { extract: { provider: 'zhipu', model: 'glm-4-flash' } },
  });
  assert.equal(view.data.process_snapshot.available, true);
  assert.equal(view.data.process_snapshot.purposes.extract.model, 'glm-4-flash');
  assert.equal(view.data.process_snapshot.purposes.extract.source, 'override');

  const noReason = await call(`${ctx.ops}/api/model-config`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { purpose: 'extract', provider: 'zhipu', model: 'glm-4-flash' },
  });
  assert.equal(noReason.status, 400);

  const badPurpose = await call(`${ctx.ops}/api/model-config`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { purpose: 'nope', provider: 'zhipu', model: 'm', reason: 'x' },
  });
  assert.equal(badPurpose.status, 400);

  const write = await call(`${ctx.ops}/api/model-config`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: {
      purpose: 'dialogue', provider: 'zhipu', model: 'glm-4-plus',
      params: { temperature: 0.7 }, is_active: true, budget_cny: 100, reason: '切到 plus',
    },
  });
  assert.equal(write.status, 200);
  assert.equal(ctx.store.state.modelConfig.length, 2);
  const auditRow = ctx.store.state.audit.find(row => row.action === 'model_config_change');
  assert.ok(auditRow);
  assert.equal(auditRow.reason, '切到 plus');
  assert.equal(auditRow.target_id, 'dialogue/zhipu/glm-4-plus');
});

test('模型配置写入前用 llm 层的同一套校验试跑，不通过就不落库', async t => {
  const ctx = await start({ llmOptions: { reject: () => true } });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const before = ctx.store.state.modelConfig.length;
  const response = await call(`${ctx.ops}/api/model-config`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { purpose: 'dialogue', provider: 'zhipu', model: 'not-a-real-model', reason: '试试' },
  });
  assert.equal(response.status, 400);
  assert.equal(response.data.error, 'invalid_model_config');
  assert.match(response.data.message, /未知模型 id/);
  // 没有落库，也没有写审计。
  assert.equal(ctx.store.state.modelConfig.length, before);
  assert.equal(ctx.store.state.audit.some(row => row.action === 'model_config_change'), false);
});

// ---------------------------------------------------------------- 提供商注册表

test('提供商注册表：列表、创建、名称归一、审计、不回显密钥', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');

  const empty = await call(`${ctx.ops}/api/providers`, { cookie: ops.cookie });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.providers, []);

  const created = await call(`${ctx.ops}/api/providers`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { name: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', is_active: true, reason: '接入中转站' },
  });
  assert.equal(created.status, 200);
  // name 被归一成小写
  assert.equal(created.data.result.name, 'openrouter');
  assert.equal(ctx.store.state.providers.length, 1);

  const auditRow = ctx.store.state.audit.find(row => row.action === 'provider_registry_change');
  assert.ok(auditRow);
  assert.equal(auditRow.target_id, 'openrouter');
  assert.equal(auditRow.reason, '接入中转站');

  const list = await call(`${ctx.ops}/api/providers`, { cookie: ops.cookie });
  assert.equal(list.data.providers.length, 1);
  assert.equal(list.data.providers[0].name, 'openrouter');
  assert.equal(list.data.providers[0].base_url, 'https://openrouter.ai/api/v1');
  // api_key 红线：provider 条目本身绝不带 api_key 字段（note 里提到"api_key 不回显"不算）。
  assert.equal('api_key' in list.data.providers[0], false);
  assert.equal(JSON.stringify(ctx.store.state.providers).includes('api_key'), false);
});

test('提供商注册表：非法 name / 缺 reason 被拒', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');

  const badName = await call(`${ctx.ops}/api/providers`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { name: 'Bad-Name!', base_url: 'https://x', reason: '试试' },
  });
  assert.equal(badName.status, 400);
  assert.equal(badName.data.error, 'bad_request');

  const noReason = await call(`${ctx.ops}/api/providers`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { name: 'openrouter', base_url: 'https://x' },
  });
  assert.equal(noReason.status, 400);
  assert.equal(ctx.store.state.providers.length, 0);
});

test('提供商测试/探测：列出模型 + 测试消息，结果脱敏', async t => {
  const probeCalls = [];
  const ctx = await start({
    llmOptions: {
      probe: (name, opts) => {
        probeCalls.push({ name, ...opts });
        return opts.kind === 'models'
          ? { ok: true, models: ['m1', 'm2'], latencyMs: 3 }
          : { ok: true, reply: 'OK', latencyMs: 4 };
      },
    },
  });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');

  const models = await call(`${ctx.ops}/api/providers/openrouter/models`, { cookie: ops.cookie });
  assert.equal(models.status, 200);
  assert.deepEqual(models.data.models, ['m1', 'm2']);

  const testMsg = await call(`${ctx.ops}/api/providers/openrouter/test`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { model: 'some-model' },
  });
  assert.equal(testMsg.status, 200);
  assert.equal(testMsg.data.reply, 'OK');

  const noModel = await call(`${ctx.ops}/api/providers/openrouter/test`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: {},
  });
  assert.equal(noModel.status, 400);

  assert.equal(probeCalls.length, 2);
  assert.equal(probeCalls[0].name, 'openrouter');
  assert.equal(probeCalls[0].kind, 'models');
  assert.equal(probeCalls[1].kind, 'chat');
  assert.equal(probeCalls[1].model, 'some-model');
});

test('llm 层校验信息里的内部文件路径被抹掉', async t => {
  const ctx = await start({
    llm: {
      modules: { config: true, usage: true, client: true },
      snapshot: () => ({ available: true, source: 'fake' }),
      validate: () => ({
        ok: false,
        message: 'override="x" is not in the model registry (backend/llm/models.cjs). '
          + 'See /srv/app/backend/llm/config.cjs and `./rel/y.js`. Registered: glm-4-plus.',
      }),
      usageSnapshot: () => null,
      hasUsageTracker: true,
    },
  });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/model-config`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { purpose: 'dialogue', provider: 'zhipu', model: 'x', reason: '试试' },
  });
  assert.equal(response.status, 400);
  assert.equal(response.text.includes('models.cjs'), false);
  assert.equal(response.text.includes('config.cjs'), false);
  assert.equal(response.text.includes('/srv/app'), false);
  assert.equal(response.text.includes('y.js'), false);
  // 有用的信息（已登记模型清单）保留。
  assert.match(response.data.message, /Registered: glm-4-plus/);
  // 兜底路径（替身没有 toPublicError）也要给出 kind / retryable 字段。
  assert.equal(typeof response.data.kind, 'string');
  assert.equal(typeof response.data.retryable, 'boolean');
});

test('llm 层提供 toPublicError 时优先用它脱敏，本地正则只做纵深防御', async t => {
  const seen = [];
  const ctx = await start({
    llm: {
      modules: { config: true, usage: true, client: true },
      snapshot: () => ({ available: true, source: 'fake' }),
      validate: () => ({
        ok: false,
        kind: 'unknown_model',
        message: 'override="x" is not in the model registry (backend/llm/models.cjs). Registered: glm-4-plus.',
      }),
      // 模拟 llm 层自己的脱敏入口：抹掉 .cjs 模块名，但不管相对路径的 .js。
      toPublicError: error => {
        seen.push(error);
        return {
          kind: error.kind || 'internal',
          message: String(error.message).replace(/[\w./\\-]*\.cjs\b/g, '<内部文件>'),
          retryable: false,
        };
      },
      usageSnapshot: () => null,
      hasUsageTracker: true,
    },
  });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/model-config`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { purpose: 'dialogue', provider: 'zhipu', model: 'x', reason: '试试' },
  });
  assert.equal(response.status, 400);
  assert.equal(response.data.error, 'invalid_model_config');
  // llm 层的 kind / retryable 被透传，不是我们自己猜的。
  assert.equal(response.data.kind, 'unknown_model');
  assert.equal(response.data.retryable, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, 'unknown_model');
  assert.equal(response.text.includes('models.cjs'), false);
  assert.match(response.data.message, /Registered: glm-4-plus/);
});

test('llm 层的白名单 message 原样透传，不再被本地正则二次处理', async t => {
  const ctx = await start({
    llm: {
      modules: { config: true, usage: true, client: true },
      snapshot: () => ({ available: true, source: 'fake' }),
      validate: () => ({ ok: false, kind: 'config', message: '原始文本（不应被使用）' }),
      // 模拟 llm 层白名单输出：含 endpoint 与环境变量名，本地正则不该动它。
      toPublicError: () => ({
        kind: 'config',
        message: 'LLM 配置校验失败（LLM_MODEL_DIALOGUE、gpt-4o、LLM_ALLOW_UNREGISTERED_MODELS）',
        retryable: false,
      }),
      usageSnapshot: () => null,
      hasUsageTracker: true,
    },
  });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/model-config`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { purpose: 'dialogue', provider: 'zhipu', model: 'x', reason: '试试' },
  });
  assert.equal(response.status, 400);
  assert.equal(response.data.kind, 'config');
  // 白名单输出必须一个字符都不变（否则前端按 kind 做的文案映射会被误伤）。
  assert.equal(
    response.data.message,
    'LLM 配置校验失败（LLM_MODEL_DIALOGUE、gpt-4o、LLM_ALLOW_UNREGISTERED_MODELS）'
  );
  assert.equal(response.data.message.includes('<内部'), false);
});

test('模型配置写回默认关闭（ADMIN_MODEL_CONFIG_WRITABLE != 1）', async t => {
  const ctx = await start({ config: { modelConfigWritable: false } });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/model-config`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { purpose: 'extract', provider: 'zhipu', model: 'glm-4-flash', reason: 'x' },
  });
  assert.equal(response.status, 403);
  assert.equal(response.data.error, 'model_config_readonly');
  const view = await call(`${ctx.ops}/api/model-config`, { cookie: ops.cookie });
  assert.equal(view.data.writable, false);
});

test('llm 层读不到配置时如实报告未接入，不伪造快照', async t => {
  const ctx = await start({ llmOptions: { unavailable: true } });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const view = await call(`${ctx.ops}/api/model-config`, { cookie: ops.cookie });
  assert.equal(view.status, 200);
  assert.equal(view.data.process_snapshot.available, false);
  assert.equal(view.data.overrides.applied, false);
});

// ---------------------------------------------------------------- 工单

test('非法工单状态转换被拒绝，状态不变，且留痕', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const result = await login(ctx.support, 'support@example.com');

  for (const [id, to] of [
    [TICKETS.OPEN, 'waiting_user'],
    [TICKETS.OPEN, 'open'],
    [TICKETS.CLOSED, 'in_progress'],
    [TICKETS.CLOSED, 'resolved'],
  ]) {
    const response = await call(`${ctx.support}/api/tickets/${id}/reply`, {
      method: 'POST', cookie: result.cookie, csrf: result.csrf, body: { body: '处理一下', status: to },
    });
    assert.equal(response.status, 400, `${id} -> ${to}`);
    assert.equal(response.data.error, 'illegal_transition');
  }
  const open = ctx.store.state.tickets.find(row => row.id === TICKETS.OPEN);
  assert.equal(open.status, 'open');
  const closed = ctx.store.state.tickets.find(row => row.id === TICKETS.CLOSED);
  assert.equal(closed.status, 'closed');
  assert.equal(ctx.store.state.messages.length, 0, '被拒的转换不应写入任何回复');
  assert.equal(
    ctx.store.state.events.filter(row => row.p_action === 'ticket_transition_rejected').length,
    4
  );

  const unknown = await call(`${ctx.support}/api/tickets/${TICKETS.OPEN}/reply`, {
    method: 'POST', cookie: result.cookie, csrf: result.csrf, body: { body: 'x', status: 'archived' },
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.error, 'unknown_state');
});

test('合法工单流转成功，数据库写 ticket_reply + ticket_status_change 审计', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const result = await login(ctx.support, 'support@example.com');
  const response = await call(`${ctx.support}/api/tickets/${TICKETS.OPEN}/reply`, {
    method: 'POST', cookie: result.cookie, csrf: result.csrf,
    body: { body: '已联系用户', status: 'in_progress', priority: 'high' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.data.result.status, 'in_progress');
  assert.deepEqual(response.data.allowed_next, ['waiting_user', 'resolved', 'closed']);

  const actions = ctx.store.state.audit.map(row => row.action);
  assert.ok(actions.includes('ticket_reply'));
  assert.ok(actions.includes('ticket_status_change'));
  const change = ctx.store.state.audit.find(row => row.action === 'ticket_status_change');
  assert.equal(change.before_state.status, 'open');
  assert.equal(change.after_state.status, 'in_progress');
  assert.equal(change.actor_id, IDS.SUPPORT_ID);
});

test('工单回复内容不能为空；已关闭工单任何回复都被数据库拒绝', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const result = await login(ctx.support, 'support@example.com');
  const empty = await call(`${ctx.support}/api/tickets/${TICKETS.OPEN}/reply`, {
    method: 'POST', cookie: result.cookie, csrf: result.csrf, body: { body: '   ' },
  });
  assert.equal(empty.status, 400);

  const closed = await call(`${ctx.support}/api/tickets/${TICKETS.CLOSED}/reply`, {
    method: 'POST', cookie: result.cookie, csrf: result.csrf, body: { body: '补充说明' },
  });
  assert.equal(closed.status, 400);
  assert.equal(closed.data.error, 'bad_request');
});

test('工单详情是客服读用户信息的唯一入口，且数据库写 profile_view 审计', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const result = await login(ctx.support, 'support@example.com');
  const detail = await call(`${ctx.support}/api/tickets/${TICKETS.OPEN}`, { cookie: result.cookie });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.allowed_next, ['in_progress', 'resolved', 'closed']);
  assert.ok(ctx.store.state.audit.some(row => row.action === 'profile_view'));
  // 详情里的用户信息由数据库 RPC 返回；本层不再做二次掩码，但绝不能带 metadata。
  assert.equal(detail.text.includes('must-not-leak'), false);
  // 关联用户带人类可读平台 ID（LP-######），供客服口头定位。
  assert.equal(detail.data.user.platform_id, 'LP-000042');
  // 客服不能通过用户接口绕过工单看用户。
  assert.equal((await call(`${ctx.support}/api/users/${IDS.END_USER_ID}`, { cookie: result.cookie })).status, 403);
});

// ---------------------------------------------------------------- 运维用户浏览

test('运维用户浏览默认关闭（503 未接入）；开启后详情走带 profile_view 审计的 RPC', async t => {
  const off = await start();
  t.after(off.close);
  const opsOff = await login(off.ops, 'ops@example.com');
  const blocked = await call(`${off.ops}/api/users`, { cookie: opsOff.cookie });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.data.error, 'not_connected');
  assert.equal(blocked.data.component, 'ops_user_browsing');
  const blockedDetail = await call(`${off.ops}/api/users/${IDS.END_USER_ID}`, { cookie: opsOff.cookie });
  assert.equal(blockedDetail.status, 503);

  const on = await start({ config: { opsUserBrowsing: true } });
  t.after(on.close);
  const ops = await login(on.ops, 'ops@example.com');
  const list = await call(`${on.ops}/api/users`, { cookie: ops.cookie });
  assert.equal(list.status, 200);
  assert.equal(list.data.users[0].email, 'r***@e***.com');
  // 列表每行带平台 ID（来自 mvp_app_user，GoTrue 不带它）。
  assert.equal(list.data.users[0].platform_id, 'LP-000042');
  assert.equal(list.text.includes('real.user@example.com'), false);
  assert.equal(list.text.includes('must-not-leak'), false);
  // 列表没有数据库 RPC，只有服务端事件审计 —— 如实标注。
  assert.ok(on.store.state.events.some(row => row.p_action === 'ops_user_list'));
  assert.equal(on.store.state.audit.some(row => row.action === 'profile_view'), false);

  const detail = await call(`${on.ops}/api/users/${IDS.END_USER_ID}`, { cookie: ops.cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.user.profile.intro.length, 201);
  assert.equal(detail.data.user.platform_id, 'LP-000042');
  assert.equal(detail.text.includes('must-not-leak'), false);
  // 详情走 p3_ops_user_snapshot，数据库写 profile_view 审计。
  const profileView = on.store.state.audit.find(row => row.action === 'profile_view');
  assert.ok(profileView, '详情必须写 profile_view 审计');
  assert.equal(profileView.after_state.via, 'p3_ops_user_snapshot');

  const missing = await call(`${on.ops}/api/users/${IDS.NOBODY_ID}`, { cookie: ops.cookie });
  assert.equal(missing.status, 404);
  const bad = await call(`${on.ops}/api/users/not-a-uuid`, { cookie: ops.cookie });
  assert.equal(bad.status, 400);
});

test('按平台 ID 搜索用户：命中返回单条（掩码一致），未命中返回空列表与提示，均写事件审计', async t => {
  const ctx = await start({ config: { opsUserBrowsing: true } });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');

  const hit = await call(`${ctx.ops}/api/users?q=LP-000042`, { cookie: ops.cookie });
  assert.equal(hit.status, 200);
  assert.equal(hit.data.users.length, 1);
  assert.equal(hit.data.users[0].id, IDS.END_USER_ID);
  assert.equal(hit.data.users[0].platform_id, 'LP-000042');
  // 搜索路径同样走 maskAuthUser：email 掩码、metadata 不泄露。
  assert.equal(hit.data.users[0].email, 'r***@e***.com');
  assert.equal(hit.text.includes('real.user@example.com'), false);
  assert.equal(hit.text.includes('must-not-leak'), false);

  const miss = await call(`${ctx.ops}/api/users?q=LP-999999`, { cookie: ops.cookie });
  assert.equal(miss.status, 200);
  assert.deepEqual(miss.data.users, []);
  assert.ok(String(miss.data.note).includes('LP-999999'));

  const qEvents = ctx.store.state.events.filter(
    row => row.p_action === 'ops_user_list' && row.p_detail && row.p_detail.q
  );
  assert.deepEqual(qEvents.map(row => row.p_detail.q), ['LP-000042', 'LP-999999']);
});

// 防回归：RPC 返回的 email 已由数据库 private.p3_mask_email 脱敏，
// 应用层**不得再套一层** maskEmail（否则域名也被掩掉，客服/运维无法辨认）。
// 这个断言在有人重新叠一层时会立刻失败。
const DB_MASKED_EMAIL = /^[^@\s]{0,2}\*\*\*@[^@\s]+\.[^@\s]+$/;

test('防双重脱敏：走 RPC 的路径输出的 email 域名必须完整', async t => {
  const ctx = await start({ config: { opsUserBrowsing: true } });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');

  // 1) 运维用户详情（p3_ops_user_snapshot）
  const detail = await call(`${ctx.ops}/api/users/${IDS.END_USER_ID}`, { cookie: ops.cookie });
  assert.equal(detail.status, 200);
  const email = detail.data.user.email;
  assert.match(email, DB_MASKED_EMAIL, `email 应为「前2字符+***+完整域名」，实际是 ${email}`);
  // 域名必须完整可见，不能是 ***@***.com 这种形态。
  assert.equal(email.endsWith('@example.com'), true, '域名必须完整保留');
  assert.equal(/@\*+(\.|$)/.test(email), false, '域名不得被掩码');
  assert.notEqual(email, 'r***@e***.com');
  // 也不能是明文。
  assert.equal(email, 're***@example.com');
  assert.equal(detail.text.includes('real.user@example.com'), false);

  // 2) 客服工单详情（p3_support_ticket_detail）同理
  const support = await login(ctx.support, 'support@example.com');
  const ticket = await call(`${ctx.support}/api/tickets/${TICKETS.OPEN}`, { cookie: support.cookie });
  assert.equal(ticket.status, 200);
  const ticketEmail = ticket.data.user.email;
  assert.match(ticketEmail, DB_MASKED_EMAIL, `工单详情 email 实际是 ${ticketEmail}`);
  assert.equal(ticketEmail.endsWith('@example.com'), true);
  assert.notEqual(ticketEmail, 'r***@e***.com');
});

test('Auth Admin API 路径（未经数据库脱敏）仍然自己脱敏', async t => {
  const ctx = await start({ config: { opsUserBrowsing: true } });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const list = await call(`${ctx.ops}/api/users`, { cookie: ops.cookie });
  assert.equal(list.status, 200);
  // 这条路拿的是原始数据，必须由 maskAuthUser 脱敏；域名也被掩码是**预期行为**。
  assert.equal(list.data.users[0].email, 'r***@e***.com');
  assert.equal(list.text.includes('real.user@example.com'), false);
  assert.equal(list.text.includes('must-not-leak'), false);
});

test('审计：全量仅超管，"只看自己"给 ops + 超管且只返回本人记录', async t => {
  const ctx = await start();
  t.after(ctx.close);

  // 先让两个不同身份各产生一条审计。
  const sup = await login(ctx.ops, 'super@example.com');
  await call(`${ctx.ops}/api/roles/grant`, {
    method: 'POST', cookie: sup.cookie, csrf: sup.csrf,
    body: { user_id: IDS.NOBODY_ID, role: 'ops', reason: '新同事入职' },
  });

  const ops = await login(ctx.ops, 'ops@example.com');
  await call(`${ctx.ops}/api/bans/ban`, {
    method: 'POST', cookie: ops.cookie, csrf: ops.csrf,
    body: { user_id: IDS.END_USER_ID, reason: '垃圾账号' },
  });

  // ops 读全量 → 403。
  const all = await call(`${ctx.ops}/api/audit`, { cookie: ops.cookie });
  assert.equal(all.status, 403);
  assert.equal(all.data.error, 'forbidden');

  // ops 读自己 → 200，且只含自己的记录。
  const self = await call(`${ctx.ops}/api/audit/self`, { cookie: ops.cookie });
  assert.equal(self.status, 200);
  assert.equal(self.data.scope, 'self');
  assert.equal(self.data.actor_id, IDS.OPS_ID);
  assert.ok(self.data.entries.length > 0);
  for (const entry of self.data.entries) {
    assert.equal(entry.actor_id, IDS.OPS_ID, '不得看到他人操作');
  }
  assert.equal(self.data.entries.some(row => row.action === 'role_grant'), false);

  // support 两者都不行。
  const support = await login(ctx.support, 'support@example.com');
  assert.equal((await call(`${ctx.support}/api/audit`, { cookie: support.cookie })).status, 403);
  assert.equal((await call(`${ctx.support}/api/audit/self`, { cookie: support.cookie })).status, 403);

  // 超管读全量 → 200，能看到两个人的记录。
  const supAll = await call(`${ctx.ops}/api/audit`, { cookie: sup.cookie });
  assert.equal(supAll.status, 200);
  assert.equal(supAll.data.scope, 'all');
  assert.ok(supAll.data.entries.some(row => row.action === 'role_grant'));
  assert.ok(supAll.data.entries.some(row => row.action === 'user_ban'));
});

test('服务端事件审计走 p3_audit_event；未配置时退回 stderr 且不影响拒绝结果', async t => {
  const logged = [];
  const ctx = await start({
    store: createFakeStore({ auditEventRpc: false }),
    log: (...args) => logged.push(args.join(' ')),
  });
  t.after(ctx.close);
  const result = await login(ctx.ops, 'nobody@example.com');
  // 留痕失败不能变成放行，也不能变成 500 掩盖真实的 403。
  assert.equal(result.status, 403);
  assert.equal(ctx.store.state.events.length, 0);
  assert.ok(logged.some(line => line.includes('[admin-event]') && line.includes('login_denied')));
});

// ---------------------------------------------------------------- 传输层安全

test('写操作缺少 CSRF token 或来源不合法时被拒', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const sup = await login(ctx.ops, 'super@example.com');
  const noCsrf = await call(`${ctx.ops}/api/roles/grant`, {
    method: 'POST', cookie: sup.cookie,
    body: { user_id: IDS.NOBODY_ID, role: 'ops', reason: 'x' },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.data.error, 'bad_csrf');

  const badOrigin = await fetch(`${ctx.ops}/api/roles/grant`, {
    method: 'POST',
    headers: {
      Cookie: sup.cookie,
      'X-CSRF-Token': sup.csrf,
      'Content-Type': 'application/json',
      Origin: 'https://evil.example.com',
    },
    body: JSON.stringify({ user_id: IDS.NOBODY_ID, role: 'ops', reason: 'x' }),
  });
  assert.equal(badOrigin.status, 403);
  assert.equal((await badOrigin.json()).error, 'bad_origin');
  assert.equal(ctx.store.state.roles.length, 3);
});

test('响应头与页面：noindex、CSP、无外部依赖，service_role 不出现在任何响应里', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const seen = [];
  const page = await call(`${ctx.ops}/`);
  seen.push(page.text);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('x-robots-tag'), /noindex/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.match(page.text, /<meta name="robots" content="noindex, nofollow, noarchive">/);
  assert.equal(/https?:\/\//.test(page.text), false, '页面不应引用任何外部资源');

  const supportPage = await call(`${ctx.support}/`);
  seen.push(supportPage.text);
  assert.match(supportPage.text, /<meta name="robots" content="noindex/);

  const css = await call(`${ctx.ops}/admin.css`);
  const js = await call(`${ctx.ops}/admin.js`);
  seen.push(css.text, js.text);
  assert.equal(js.text.includes(ctx.config.opsPath), false, '前端脚本里不应硬编码后台路径');
  assert.equal(js.text.includes(ctx.config.supportPath), false);

  const sup = await login(ctx.ops, 'super@example.com');
  for (const path of ['/api/session', '/api/usage', '/api/roles', '/api/audit', '/api/bans', '/api/tickets', '/api/model-config']) {
    const response = await call(`${ctx.ops}${path}`, { cookie: sup.cookie });
    seen.push(response.text);
    assert.equal(response.status, 200, path);
  }
  for (const text of seen) {
    assert.equal(text.includes(ctx.config.secretKey), false, 'service_role 泄漏');
    assert.equal(text.includes('test-anon-key'), false);
    assert.equal(text.includes('token-for-'), false, 'access_token 泄漏');
  }
});

test('错误响应不泄露内部结构（数据库错误细节不透传）', async t => {
  const broken = createFakeStore();
  broken.usage.summary = async () => {
    const error = new Error('connect ECONNREFUSED 127.0.0.1:54321 at Object.<anonymous> (/secret/path/store.cjs:42:13)');
    error.name = 'StoreError';
    throw error;
  };
  const ctx = await start({ store: broken });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/usage`, { cookie: ops.cookie });
  assert.equal(response.status, 500);
  assert.equal(response.data.error, 'internal_error');
  assert.equal(response.text.includes('ECONNREFUSED'), false);
  assert.equal(response.text.includes('store.cjs'), false);
  assert.equal(response.text.includes('127.0.0.1:54321'), false);
});

test('数据库返回 42501 / 22023 / P0002 时映射为 403 / 400 / 404，且不透传 PG 消息', async t => {
  const { RpcError } = require('./store.cjs');
  const broken = createFakeStore();
  const cases = [
    ['forbidden', 403],
    ['bad_request', 400],
    ['not_found', 404],
  ];
  for (const [kind, status] of cases) {
    broken.roles.list = async () => {
      const error = new RpcError(kind, '42501');
      error.message = '缺少角色：ops/super_admin (42501)';
      throw error;
    };
    const ctx = await start({ store: broken });
    const sup = await login(ctx.ops, 'super@example.com');
    const response = await call(`${ctx.ops}/api/roles`, { cookie: sup.cookie });
    assert.equal(response.status, status, kind);
    assert.equal(response.text.includes('缺少角色'), false);
    await ctx.close();
  }
});

test('access_token 过期（数据库 PGRST301）时销毁会话并返回 401', async t => {
  const { RpcError } = require('./store.cjs');
  const broken = createFakeStore();
  broken.usage.summary = async () => { throw new RpcError('token_expired', 'PGRST301'); };
  const ctx = await start({ store: broken });
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const response = await call(`${ctx.ops}/api/usage`, { cookie: ops.cookie });
  assert.equal(response.status, 401);
  assert.equal(response.data.error, 'unauthenticated');
  const again = await call(`${ctx.ops}/api/session`, { cookie: ops.cookie });
  assert.equal(again.status, 401);
});

test('认证服务不可达时返回 503（fail closed），不伪装成密码错误', async t => {
  const broken = {
    available: true,
    async loginWithPassword() {
      const { AuthError } = require('./auth.cjs');
      throw new AuthError('auth_unreachable');
    },
  };
  const ctx = await start({ authClient: broken });
  t.after(ctx.close);
  const result = await login(ctx.ops, 'ops@example.com', 'correct-password');
  assert.equal(result.status, 503);
  assert.equal(result.data.error, 'not_connected');
  assert.equal(result.data.component, 'auth');
  assert.equal(result.cookie, '');
});

test('登录限流：连续失败后返回 429', async t => {
  const ctx = await start();
  t.after(ctx.close);
  for (let i = 0; i < 8; i += 1) {
    const response = await login(ctx.ops, 'ops@example.com', 'wrong');
    assert.equal(response.status, 401);
  }
  const blocked = await login(ctx.ops, 'ops@example.com', 'wrong');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.data.error, 'too_many_attempts');
});

test('退出登录后会话失效', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  const out = await call(`${ctx.ops}/api/logout`, { method: 'POST', cookie: ops.cookie });
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await call(`${ctx.ops}/api/session`, { cookie: ops.cookie })).status, 401);
  assert.ok(ctx.store.state.events.some(row => row.p_action === 'logout'));
});

test('角色被撤销后，即使会话未过期也立刻失效（服务端重查角色）', async t => {
  const ctx = await start();
  t.after(ctx.close);
  const ops = await login(ctx.ops, 'ops@example.com');
  assert.equal((await call(`${ctx.ops}/api/session`, { cookie: ops.cookie })).status, 200);

  ctx.store.state.roles.find(item => item.user_id === IDS.OPS_ID).revoked_at = '2026-12-04T00:00:00.000Z';
  const realNow = Date.now;
  Date.now = () => realNow() + 60 * 1000;
  try {
    const response = await call(`${ctx.ops}/api/session`, { cookie: ops.cookie });
    assert.equal(response.status, 403);
    assert.equal(response.data.error, 'forbidden');
  } finally {
    Date.now = realNow;
  }
});
