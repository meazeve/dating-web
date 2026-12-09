'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProviderSettings } = require('./provider-settings.cjs');
const { loadConfig } = require('./config.cjs');
const { createClient } = require('./client.cjs');
const { createUsageTracker } = require('./usage.cjs');

test('OpenMinds uses encrypted settings and adapts Responses requests, output and usage', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openminds-wire-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secret = 'fixture-openminds-secret';
  const env = {
    LLM_PROVIDER: 'zhipu',
    ZHIPU_API_KEY: 'fixture-zhipu-key',
    LLM_PROVIDER_DIALOGUE: 'openminds',
    LLM_PROVIDER_SETTINGS_FILE: path.join(dir, 'providers.json'),
  };
  const settings = createProviderSettings(env);
  settings.save('openminds', { apiKey: secret, managed: true });
  assert.equal(fs.readFileSync(env.LLM_PROVIDER_SETTINGS_FILE, 'utf8').includes(secret), false);
  assert.equal(settings.publicView('openminds').credential_configured, true);

  const config = loadConfig(settings.mergeEnv(env));
  assert.equal(config.providers.openminds.baseUrl, 'https://openminds.one/v1');
  assert.equal(config.providers.openminds.wireApi, 'responses');

  const requests = [];
  const usage = createUsageTracker();
  const client = createClient(config, {
    usage,
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), headers: options.headers, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({
        id: 'resp_test',
        status: 'completed',
        model: 'gpt-6.1-sol',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello from responses' }] }],
        usage: { input_tokens: 21, output_tokens: 7, total_tokens: 28, input_tokens_details: { cached_tokens: 3 } },
      }), { headers: { 'content-type': 'application/json' } });
    },
  });

  const result = await client.chat({
    purpose: 'dialogue',
    messages: [{ role: 'system', content: 'Be concise.' }, { role: 'user', content: 'Hello' }],
    responseFormat: 'json',
    maxTokens: 24,
  });

  assert.equal(result.content, 'hello from responses');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.provider, 'openminds');
  assert.equal(result.usage.promptTokens, 21);
  assert.equal(result.usage.completionTokens, 7);
  assert.equal(result.usage.totalTokens, 28);
  assert.equal(result.usage.promptCacheHitTokens, 3);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://openminds.one/v1/responses');
  assert.equal(requests[0].headers.Authorization, `Bearer ${secret}`);
  assert.equal(requests[0].headers['x-openai-actor-authorization'], 'local-image-extension');
  assert.equal(requests[0].body.model, 'gpt-6.1-sol');
  assert.deepEqual(requests[0].body.input, [{ role: 'system', content: 'Be concise.' }, { role: 'user', content: 'Hello' }]);
  assert.equal(requests[0].body.max_output_tokens, 24);
  assert.deepEqual(requests[0].body.text, { format: { type: 'json_object' } });
  assert.equal(requests[0].body.store, false);
  assert.equal(requests[0].body.stream, false);
  assert.equal(usage.entries()[0].endpoint, 'responses');
  assert.equal(usage.entries()[0].costCny, null);
});
