'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeRouting, collectIssues, fingerprint } = require('./llm-preflight.cjs');
const { loadConfig } = require('../llm/config.cjs');

const ZHIPU = { ZHIPU_API_KEY: 'zp-test-abcdef123456' };

test('指纹只显示前 4 位与长度，不含密钥后段', () => {
  const fp = fingerprint('sk-0123456789abcdef');
  assert.equal(fp, 'sk-0…（19 位）');
  assert.equal(fingerprint(''), null);
  assert.equal(fingerprint('abc'), '****（3 位）');
  assert.equal(fingerprint('sk-0123456789abcdef').includes('0123'), false);
});

test('路由清单透出 provider / model / 来源 / key 变量名，且不含密钥值', () => {
  const config = loadConfig(ZHIPU);
  const rows = describeRouting(config);
  assert.deepEqual(
    rows.map(row => row.purpose),
    ['extract', 'dialogue', 'dialogue_judge', 'dialogue_express', 'reason_card', 'embedding']
  );
  const extract = rows.find(row => row.purpose === 'extract');
  assert.equal(extract.provider, 'zhipu');
  assert.equal(extract.apiKeyEnv, 'ZHIPU_API_KEY');
  assert.equal(extract.apiKeyConfigured, true);
  const text = JSON.stringify(rows);
  assert.equal(text.includes(ZHIPU.ZHIPU_API_KEY), false);
});

test('缺 key 记为 error；LLM_PROVIDER 未设置记为 warn', () => {
  const env = { LLM_PROVIDER: 'zhipu' };
  // loadConfig 会拒绝缺 key 的 env，所以这里先补一个 key 拿到结构再看规则是否独立工作。
  const issuesMissingProvider = collectIssues(loadConfig(ZHIPU), {});
  assert.deepEqual(issuesMissingProvider.map(i => i.level), ['warn']);
  // 直接构造：provider 缺 key 的情形（loadConfig 已拦截，这里验证规则本身）。
  const fake = {
    provider: 'zhipu',
    routes: { dialogue: { provider: 'zhipu', model: 'glm-4-air-250414' } },
    providers: { zhipu: { apiKey: '', apiKeyEnv: 'ZHIPU_API_KEY' } },
  };
  const issues = collectIssues(fake, env);
  assert.ok(issues.some(i => i.level === 'error' && /ZHIPU_API_KEY/.test(i.message)));
});
