/*
 * P2 onboarding-api.js 契约测试。零依赖，node tests 直接跑。
 * 运行：node onboarding.test.cjs      （node --test 会 spawn 子进程，在受限沙箱下会 EPERM）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'onboarding-api.js'), 'utf8');

function load(opts) {
  const sandbox = {
    crypto: { randomUUID: () => (opts && opts.uuid) || '11111111-1111-4111-8111-111111111111' },
    KB: { session: (opts && opts.session) === undefined ? { user: { id: 'user-a' } } : opts.session }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SRC, sandbox);
  return sandbox.OnboardingAPI;
}

function transportStub(response) {
  const calls = [];
  return {
    calls,
    request(p, b) { calls.push({ path: p, body: b }); return Promise.resolve(response); }
  };
}

test('模块暴露 8 个状态与 12 个字段', () => {
  const api = load();
  assert.equal(api.STATES.length, 8);
  assert.equal(Object.keys(api.FIELDS).length, 12);
  assert.equal(api.FIELDS.gender.sensitivity, 'high');
});

test('未登录时拒绝且不发请求', async () => {
  const t = transportStub({ ok: true, data: {} });
  const api = load({ session: null }).createOnboardingApi({ transport: t });
  const r = await api.start();
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'NOT_SIGNED_IN');
  assert.equal(t.calls.length, 0);
});

test('没有 transport 时报 MISSING_TRANSPORT，不伪造成功', async () => {
  const api = load().createOnboardingApi({});
  const r = await api.getDraft('s1');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'MISSING_TRANSPORT');
});

test('草稿校验：answered 必须有值，unknown 不能带值', () => {
  const api = load();
  assert.equal(api.validateDraft({ gender: { status: 'answered', value: 'female' } }).length, 0);
  assert.equal(api.validateDraft({ gender: { status: 'answered' } }).length, 1);
  assert.equal(api.validateDraft({ city: { status: 'unknown', value: '杭州' } }).length, 1);
  assert.equal(api.validateDraft({ height_cm: { status: 'answered', value: 300 } }).length, 1);
  assert.equal(api.validateDraft({ bio_text: { status: 'answered', value: 'x'.repeat(2001) } }).length, 1);
  assert.equal(api.validateDraft({ not_a_field: { status: 'answered', value: 1 } }).length, 1);
});

test('sendMessage 重试复用同一 client_message_id', async () => {
  const t = transportStub({ ok: true, data: { reply: 'ok' } });
  const api = load().createOnboardingApi({ transport: t });
  const r1 = await api.sendMessage('s1', '你好', 'key-1');
  const r2 = await api.sendMessage('s1', '你好', 'key-1');
  assert.equal(r1.ok, true);
  assert.equal(t.calls[0].body.client_message_id, 'key-1');
  assert.equal(t.calls[1].body.client_message_id, 'key-1');
  assert.equal(r2.data.client_message_id, 'key-1');
});

test('sendMessage 拒绝空消息与超长消息', async () => {
  const t = transportStub({ ok: true, data: {} });
  const api = load().createOnboardingApi({ transport: t });
  assert.equal((await api.sendMessage('s1', '   ')).error.code, 'BAD_ARGUMENT');
  assert.equal((await api.sendMessage('s1', 'x'.repeat(4001))).error.code, 'BAD_ARGUMENT');
  assert.equal(t.calls.length, 0);
});

test('confirm 并发点击只发一次请求', async () => {
  let resolveLater;
  const pending = new Promise(r => { resolveLater = r; });
  const calls = [];
  const transport = { request(p, b) { calls.push(b); return pending; } };
  const api = load().createOnboardingApi({ transport });
  const payload = { draft_version: 2, fields: { city: { status: 'answered', value: '杭州' } }, idempotency_key: 'key-x' };
  const p1 = api.confirm('s1', payload);
  const p2 = api.confirm('s1', payload);
  assert.equal(calls.length, 1);
  resolveLater({ ok: true, data: { admitted: false, admission_reason: 'field_set_unconfirmed' } });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, r2);
  assert.equal(r1.data.notice, 'field_set_unconfirmed');
});

test('confirm 校验失败时不发请求', async () => {
  const t = transportStub({ ok: true, data: {} });
  const api = load().createOnboardingApi({ transport: t });
  const r = await api.confirm('s1', { draft_version: 1, fields: { height_cm: { status: 'answered', value: 10 } } });
  assert.equal(r.error.code, 'VALIDATION');
  assert.equal(t.calls.length, 0);
});

test('confirm 后 in-flight 清空，可再次提交', async () => {
  let n = 0;
  const transport = { request() { n += 1; return Promise.resolve({ ok: true, data: { admitted: false, admission_reason: 'all_unknown' } }); } };
  const api = load().createOnboardingApi({ transport });
  const payload = { draft_version: 1, fields: { city: { status: 'answered', value: 'A' } }, idempotency_key: 'k' };
  await api.confirm('s1', payload);
  await api.confirm('s1', payload);
  assert.equal(n, 2);
});

test('不进入演示模式、不内联密钥', () => {
  assert.equal(/preview/i.test(SRC), false);
  assert.equal(/sb_(publishable|secret)_/.test(SRC), false);
  assert.equal(/fetch\(|XMLHttpRequest/.test(SRC), false);
});
