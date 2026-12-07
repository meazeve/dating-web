'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createProviderSettings } = require('../llm/provider-settings.cjs');
const { createEngineLlm } = require('../llm/engine-llm.cjs');
const { createUsageTracker } = require('../llm/usage.cjs');
const { createLedgerSink } = require('../llm/ledger-sink.cjs');
const { createClient } = require('../llm/client.cjs');
const { loadConfig, deriveOverrides } = require('../llm/config.cjs');
const { createAdminServer, COOKIE_NAME } = require('./server.cjs');
const { createSessionStore } = require('./auth.cjs');
const { createFakeStore, createFakeAuthClient, makeConfig, IDS } = require('./test-helpers.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dating-providers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: 'fixture-only-key', LLM_PROVIDER_SETTINGS_FILE: path.join(dir, 'providers.json') };
  return { dir, env, settings: createProviderSettings(env) };
}
const model = { id: 'custom-chat', kind: 'chat', input_cny_per_million: 2, output_cny_per_million: 6 };
const registry = [{ name: 'custom', base_url: 'https://provider.example/v1', is_active: true }];
function reply(usage = { prompt_tokens: 1000, completion_tokens: 500 }) {
  return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage }), { headers: { 'content-type': 'application/json' } });
}

test('provider credentials are encrypted, retained on blank edit and never returned publicly', t => {
  const { env, settings } = fixture(t);
  const secret = crypto.randomBytes(24).toString('hex');
  settings.save('custom', { apiKey: secret, models: [model] });
  assert.equal(fs.readFileSync(env.LLM_PROVIDER_SETTINGS_FILE, 'utf8').includes(secret), false);
  assert.equal(JSON.stringify(settings.publicView('custom')).includes(secret), false);
  assert.equal(settings.publicView('custom').credential_configured, true);
  settings.save('custom', { apiKey: '', models: [model] });
  assert.ok(settings.mergeEnv(env).LLM_API_KEY_CUSTOM === secret);
  assert.throws(() => settings.save('../escape', { apiKey: secret }));
  assert.throws(() => settings.save('custom', { models: [model, model] }));
  assert.throws(() => settings.save('custom', { models: [{ ...model, input_cny_per_million: -1 }] }));
});

test('usage recording leaves the original zhipu engine route intact', async t => {
  const { env } = fixture(t);
  const entries = [];
  const requests = [];
  const llm = createEngineLlm(env, {
    usageSink: async entry => entries.push(entry),
    fetchImpl: async (url, options) => { requests.push({ url: String(url), body: JSON.parse(options.body) }); return reply(); }
  });
  for (let i = 0; i < 2; i += 1) await llm.complete({ purpose: 'dialogue.agent_turn', messages: [{ role: 'user', content: 'hello' }], requestId: 'same-http-request' });
  assert.equal(requests[0].url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
  assert.equal(requests[0].body.model, 'glm-4-air-250414');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].totalTokens, 1500);
  assert.notEqual(entries[0].requestId, entries[1].requestId);
});

test('missing upstream usage and unknown provider pricing stay unpriced', async () => {
  const tracker = createUsageTracker();
  const config = loadConfig({ LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: 'fixture' });
  const client = createClient(config, { usage: tracker, fetchImpl: async () => reply(null) });
  await client.chat({ messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(tracker.entries()[0].priced, false);
  assert.equal(tracker.entries()[0].costCny, null);
  const entry = await tracker.record({ purpose: 'dialogue', provider: 'another', model: 'glm-4-plus', endpoint: 'chat/completions', status: 'ok', promptTokens: 100, completionTokens: 10 });
  assert.equal(entry.costCny, null);
});

test('provider failover records both failure and success without request-id collision', async () => {
  const tracker = createUsageTracker();
  const config = loadConfig({ ZHIPU_API_KEY: 'fixture', DEEPSEEK_API_KEY: 'fixture', LLM_MAX_RETRIES: '0', LLM_FALLBACK_PROVIDER: 'deepseek', LLM_FALLBACK_MODEL: 'deepseek-chat' });
  const client = createClient(config, { usage: tracker, fetchImpl: async url => String(url).includes('bigmodel') ? new Response('{}', { status: 429 }) : reply() });
  const result = await client.chat({ messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(result.provider, 'deepseek');
  const entries = tracker.entries();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].status, 'error');
  assert.equal(entries[1].status, 'ok');
  assert.notEqual(entries[0].requestId, entries[1].requestId);
});

test('ledger sink sends RPC contract and fails without exposing keys or upstream body', async () => {
  const requests = [];
  const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-key' };
  const sink = createLedgerSink(env, async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return new Response('{}'); });
  const tracker = createUsageTracker({ sink });
  await tracker.record({ purpose: 'dialogue', provider: 'zhipu', model: 'glm-4-plus', endpoint: 'chat/completions', status: 'ok', promptTokens: 10, completionTokens: 2 });
  assert.equal(requests[0].body.p_total_tokens, 12);
  assert.ok(requests[0].url.endsWith('/rpc/p3_record_llm_usage'));
  const failed = createLedgerSink(env, async () => new Response('private upstream detail', { status: 500 }));
  await assert.rejects(failed(tracker.entries()[0]), error => error.code === 'LLM_LEDGER_WRITE_FAILED' && !error.message.includes('private'));
});

async function adminFixture(t) {
  const base = fixture(t);
  const store = createFakeStore();
  const config = makeConfig();
  const sessions = createSessionStore({ ttlMs: config.sessionTtlMs });
  const session = sessions.create({ userId: IDS.OPS_ID, email: 'ops@example.com', accessToken: 'token-for-' + IDS.OPS_ID, roles: ['ops'] });
  const server = createAdminServer({ env: base.env, config, store, sessions, authClient: createFakeAuthClient(), providerSettings: base.settings });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/' + config.opsPath;
  async function call(endpoint, body, extra = {}) {
    return new Promise((resolve, reject) => {
      const request = require('node:http').request(url + endpoint, { method: body ? 'POST' : 'GET', headers: { Cookie: COOKIE_NAME + '=' + session.token, 'X-CSRF-Token': session.csrf, 'Content-Type': 'application/json', ...extra } }, response => {
        let text = '';
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(text) }));
      });
      request.on('error', reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
  }
  return { ...base, call, store };
}

test('registering a new provider preserves every original model configuration row', async t => {
  const { call, settings, store } = await adminFixture(t);
  const before = structuredClone(store.state.modelConfig);
  const secret = crypto.randomBytes(16).toString('hex');
  const saved = await call('/api/providers', { name: 'custom', base_url: registry[0].base_url, api_key: secret, models: [model], reason: 'fixture' });
  assert.equal(saved.status, 200);
  assert.equal(JSON.stringify(saved).includes(secret), false);
  const list = await call('/api/providers');
  assert.equal(list.data.providers[0].credential_configured, true);
  assert.equal(JSON.stringify(list).includes(secret), false);
  assert.equal(settings.publicView('custom').models[0].id, model.id);
  assert.deepEqual(store.state.modelConfig, before);
  for (const name of ['zhipu', 'tokenhub', 'amd', 'tokenhub2', 'tokenhub3']) {
    const blocked = await call('/api/providers', { name, base_url: 'https://replacement.example/v1', api_key: 'fixture-only', reason: 'fixture' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.error, 'existing_provider_protected');
    assert.equal(settings.publicView(name).credential_configured, false);
  }
  assert.deepEqual(store.state.modelConfig, before);
});

test('provider write requires CSRF; non-TLS public host cannot upload secrets', async t => {
  const { call, settings } = await adminFixture(t);
  const body = { name: 'custom', api_key: 'fixture-secret', base_url: registry[0].base_url, models: [model], reason: 'fixture' };
  assert.equal((await call('/api/providers', body, { 'X-CSRF-Token': '' })).status, 403);
  const blocked = await call('/api/providers', body, { Host: 'public.example' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error, 'https_required');
  assert.equal(settings.publicView('custom').credential_configured, false);
  assert.equal((await call('/api/providers', { ...body, api_key: undefined, models: [{ ...model, input_cny_per_million: -1 }] })).status, 400);
});

test('new-provider settings cannot change original credentials, routes or fallback chain', async t => {
  const { env, settings } = fixture(t);
  Object.assign(env, {
    LLM_API_KEY_TOKENHUB: 'fixture-hub', LLM_API_KEY_TOKENHUB2: 'fixture-hub-2', LLM_API_KEY_TOKENHUB3: 'fixture-hub-3', LLM_API_KEY_AMD: 'fixture-amd',
    LLM_FALLBACK_CHAIN: 'tokenhub:minimax-m2.7,tokenhub2:minimax-m2.7,tokenhub3:minimax-m2.7,amd:Qwen3.8-Flash-Next'
  });
  const before = loadConfig(env);
  settings.save('custom', { apiKey: 'fixture-key', models: [model] });
  const after = loadConfig(env);
  assert.deepEqual(after, before);
  assert.deepEqual(Object.keys(after.providers).sort(), ['zhipu', 'tokenhub', 'amd', 'tokenhub2', 'tokenhub3'].sort());
  for (const name of Object.keys(after.providers)) assert.throws(() => settings.save(name, { apiKey: 'replacement' }), /protected/);
  assert.deepEqual(settings.mergeEnv(env).ZHIPU_API_KEY, env.ZHIPU_API_KEY);
  assert.deepEqual(loadConfig(env), before);
});
