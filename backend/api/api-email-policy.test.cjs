'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withApi } = require('./test-support/harness.cjs');

test('GET /api/auth/email-policy：公开、返回主流邮箱域名列表', async () => {
  await withApi({}, async api => {
    const res = await api.request('GET', '/api/auth/email-policy');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    const domains = res.body.data.domains;
    assert.ok(Array.isArray(domains) && domains.length >= 10);
    for (const expected of ['qq.com', '163.com', 'gmail.com', 'outlook.com', 'icloud.com']) {
      assert.ok(domains.includes(expected), 'missing ' + expected);
    }
    assert.ok(domains.every(item => typeof item === 'string' && item === item.toLowerCase()));
    // 不泄露任何用户数据 / 密钥
    assert.doesNotMatch(res.text, /service_role|anon_key|password/i);
  });
});