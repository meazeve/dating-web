'use strict';

/**
 * /api/capabilities 与 /healthz 扩展测试（P0 seam）
 * 覆盖：公开访问、形状、mock/not_configured 标注、不泄露密钥。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { withApi } = require('./test-support/harness.cjs');

test('GET /api/capabilities：公开、版本/特性/六个 provider 齐全', async () => {
  await withApi({ env: { LLM_PROVIDER: 'mock' } }, async api => {
    const res = await api.request('GET', '/api/capabilities');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.error, null);
    const data = res.body.data;
    assert.equal(data.version, 1);
    assert.ok(Number.isFinite(new Date(data.generatedAt).getTime()));
    assert.deepEqual(data.features, {
      decisionSupport: true,
      reviewQueue: true,
      weeklyScheduler: true,
      realTimeChat: false,
      payments: false
    });
    assert.deepEqual(
      Object.keys(data.providers).sort(),
      ['auth', 'llm', 'moderation', 'notification', 'payment', 'storage']
    );
    assert.equal(data.providers.llm.mode, 'mock');
    assert.equal(data.providers.llm.status, 'ok');
    assert.equal(data.providers.llm.available, true);
    assert.equal(data.providers.notification.mode, 'db');
    assert.equal(data.providers.storage.mode, 'none');
    assert.equal(data.providers.storage.status, 'not_configured');
    assert.equal(data.providers.payment.available, false);
  });
});

test('GET /api/capabilities：未配置真实能力时标注 not_configured，且不外泄密钥', async () => {
  await withApi({
    env: {
      LLM_PROVIDER: 'zhipu',
      LLM_API_KEY: 'placeholder-llm-key',
      SUPABASE_URL: 'https://example.invalid',
      SUPABASE_SERVICE_ROLE_KEY: 'placeholder-service-role'
    }
  }, async api => {
    const res = await api.request('GET', '/api/capabilities');
    assert.equal(res.status, 200);
    const llm = res.body.data.providers.llm;
    assert.equal(llm.provider, 'zhipu');
    assert.equal(llm.mode, 'real');
    assert.equal(llm.status, 'not_configured');
    assert.equal(llm.available, false);
    assert.doesNotMatch(res.text, /placeholder-llm-key|placeholder-service-role|example\.invalid/i);
  });
});

test('GET /healthz：保留旧字段，并新增 provider 摘要与整体能力状态', async () => {
  await withApi({ env: { LLM_PROVIDER: 'mock' } }, async api => {
    const res = await api.request('GET', '/healthz');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    const data = res.body.data;
    assert.equal(typeof data.status, 'string');
    assert.equal(data.version, '0.1.0');
    assert.ok(Number.isFinite(new Date(data.time).getTime()));
    assert.equal(data.driver, 'memory');
    assert.equal(data.dependencies.db, 'memory');
    assert.equal(data.dependencies.auth, 'not_configured');
    assert.equal(data.dependencies.llm, 'mock');

    assert.equal(data.providers.llm.mode, 'mock');
    assert.equal(data.providers.llm.status, 'ok');
    assert.equal(data.providers.notification.mode, 'db');
    assert.equal(data.providers.storage.status, 'not_configured');
    assert.deepEqual(Object.keys(data.providers).sort(), [
      'auth', 'llm', 'moderation', 'notification', 'payment', 'storage'
    ]);
    assert.equal(data.capabilities.version, 1);
    assert.equal(typeof data.capabilities.overallStatus, 'string');
    assert.doesNotMatch(res.text, /service_role|anon_key|password|sk-/i);
  });
});
