'use strict';

/**
 * Provider 注册表单元测试（P0 seam）
 * 覆盖：各 kind 的 mode/status/available 组合、整体状态、快照形状、不泄露密钥。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createProviderRegistry,
  CAPABILITY_VERSION,
  PROVIDER_KINDS
} = require('./index.cjs');

test('llm：未配置 / mock / real 就绪 / real 未就绪 / 未知 provider', () => {
  const none = createProviderRegistry({ env: {} }).get('llm');
  assert.equal(none.mode, 'none');
  assert.equal(none.status, 'not_configured');
  assert.equal(none.available, false);

  const mock = createProviderRegistry({ env: { LLM_PROVIDER: 'mock' } }).get('llm');
  assert.deepEqual(
    { provider: mock.provider, mode: mock.mode, status: mock.status, available: mock.available },
    { provider: 'mock', mode: 'mock', status: 'ok', available: true }
  );

  const ready = createProviderRegistry({ env: { LLM_PROVIDER: 'deepseek' }, llm: { complete() {} } }).get('llm');
  assert.equal(ready.mode, 'real');
  assert.equal(ready.status, 'ok');
  assert.equal(ready.available, true);

  const notReady = createProviderRegistry({ env: { LLM_PROVIDER: 'zhipu' } }).get('llm');
  assert.equal(notReady.mode, 'real');
  assert.equal(notReady.status, 'not_configured');
  assert.equal(notReady.available, false);
  assert.equal(notReady.details.reason, 'provider_not_ready');

  const unknown = createProviderRegistry({ env: { LLM_PROVIDER: 'openai' } }).get('llm');
  assert.equal(unknown.status, 'not_configured');
  assert.equal(unknown.details.reason, 'unknown_provider');
});

test('moderation：默认 mock；配置真实供应商只算占位（degraded）', () => {
  const fallback = createProviderRegistry({ env: {} }).get('moderation');
  assert.equal(fallback.provider, 'mock');
  assert.equal(fallback.mode, 'mock');
  assert.equal(fallback.status, 'ok');
  assert.equal(fallback.available, true);

  const placeholder = createProviderRegistry({ env: { CONTENT_MODERATION_PROVIDER: 'tencent' } }).get('moderation');
  assert.equal(placeholder.provider, 'tencent');
  assert.equal(placeholder.mode, 'real');
  assert.equal(placeholder.status, 'degraded');
  assert.equal(placeholder.available, false);
  assert.equal(placeholder.details.reason, 'adapter_placeholder');
});

test('auth：真实配置 / dev auth / 完全未配置', () => {
  const real = createProviderRegistry({
    env: {},
    auth: { configured: true, devAuthEnabled: false }
  }).get('auth');
  assert.equal(real.provider, 'supabase');
  assert.equal(real.mode, 'real');
  assert.equal(real.status, 'ok');
  assert.equal(real.available, true);

  const dev = createProviderRegistry({ env: {}, auth: { configured: false, devAuthEnabled: true } }).get('auth');
  assert.equal(dev.provider, 'dev');
  assert.equal(dev.mode, 'dev');
  assert.equal(dev.status, 'ok');

  const none = createProviderRegistry({ env: {} }).get('auth');
  assert.equal(none.mode, 'none');
  assert.equal(none.status, 'not_configured');
  assert.equal(none.available, false);
});

test('notification / storage / payment：站内信可用，其余为 none 占位', () => {
  const registry = createProviderRegistry({ env: {} });
  const notification = registry.get('notification');
  assert.equal(notification.mode, 'db');
  assert.equal(notification.status, 'ok');
  assert.equal(notification.available, true);
  assert.deepEqual(notification.details.channels.sms, { mode: 'none', status: 'not_configured', available: false });
  assert.equal(notification.details.channels.push.available, false);
  assert.equal(notification.details.channels.in_app.mode, 'db');

  for (const kind of ['storage', 'payment']) {
    const row = registry.get(kind);
    assert.equal(row.mode, 'none', kind);
    assert.equal(row.status, 'not_configured', kind);
    assert.equal(row.available, false, kind);
  }
});

test('list/get/snapshot：顺序稳定、整体状态与版本正确', () => {
  const registry = createProviderRegistry({
    env: { LLM_PROVIDER: 'mock' },
    auth: { configured: false, devAuthEnabled: true }
  });
  assert.deepEqual(registry.list().map(row => row.kind), PROVIDER_KINDS.slice());
  assert.equal(registry.get('not-a-kind'), null);
  assert.equal(registry.overallStatus(), 'ok');

  const snapshot = registry.snapshot();
  assert.equal(snapshot.version, CAPABILITY_VERSION);
  assert.ok(Number.isFinite(new Date(snapshot.generatedAt).getTime()));
  assert.equal(snapshot.overallStatus, 'ok');
  assert.deepEqual(Object.keys(snapshot.providers).sort(), PROVIDER_KINDS.slice().sort());

  const degraded = createProviderRegistry({
    env: { LLM_PROVIDER: 'mock', CONTENT_MODERATION_PROVIDER: 'aliyun' },
    auth: { configured: true, devAuthEnabled: false }
  });
  assert.equal(degraded.overallStatus(), 'degraded');

  const blank = createProviderRegistry({ env: {} });
  assert.equal(blank.overallStatus(), 'ok', 'moderation/notification 仍可用，不应误报 not_configured');
});

test('快照不含密钥 / URL / token（即使 env 里塞满敏感值）', () => {
  const registry = createProviderRegistry({
    env: {
      LLM_PROVIDER: 'zhipu',
      LLM_API_KEY: 'placeholder-llm-key',
      SUPABASE_URL: 'https://example.invalid',
      SUPABASE_SERVICE_ROLE_KEY: 'placeholder-service-role',
      SUPABASE_ANON_KEY: 'placeholder-anon',
      DATABASE_URL: 'postgres://placeholder@example.invalid/db',
      CONTENT_MODERATION_PROVIDER: 'tencent',
      TENCENT_SECRET_KEY: 'placeholder-tenant-secret'
    },
    auth: { configured: true, devAuthEnabled: true }
  });
  const text = JSON.stringify(registry.snapshot());
  assert.doesNotMatch(text, /placeholder-llm-key|placeholder-service-role|placeholder-anon|placeholder-tenant-secret/i);
  assert.doesNotMatch(text, /example\.invalid|postgres:\/\/|password|Bearer/i);
});
