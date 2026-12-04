'use strict';

/**
 * 真实 provider 适配器单测（不联网：注入 fetchImpl）
 * 覆盖：purpose 映射、容错 JSON 解析、鉴权/请求体形状、返回契约、缺密钥报错。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createEngineLlm, mapPurpose, parseJsonLoose } = require('./engine-llm.cjs');
const { parseEnvText, loadEnvFile } = require('./env-file.cjs');

const ENV = Object.freeze({ LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: 'test-key-0123456789' });

function zhipuResponse(content, usage) {
  return {
    status: 200,
    ok: true,
    headers: {},
    async text() {
      return JSON.stringify({
        model: 'glm-4-flash',
        choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: usage || { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 }
      });
    }
  };
}

test('purpose 映射：引擎 purpose → LLM 层 4 个已注册用途', () => {
  assert.equal(mapPurpose('onboarding_turn'), 'extract');
  assert.equal(mapPurpose('dialogue.criteria_plan'), 'dialogue');
  assert.equal(mapPurpose('dialogue.agent_turn'), 'dialogue');
  assert.equal(mapPurpose('dialogue.moderator'), 'dialogue');
  assert.equal(mapPurpose('dialogue.reason_card'), 'reason_card');
  assert.equal(mapPurpose('dialogue.decision_support'), 'dialogue');
  assert.equal(mapPurpose('something_else'), 'dialogue');
});

test('parseJsonLoose：裸 JSON / ```json 围栏 / 前后噪声 / 坏 JSON', () => {
  assert.deepEqual(parseJsonLoose('{"reply":"hi"}'), { reply: 'hi' });
  assert.deepEqual(parseJsonLoose('```json\n{"reply":"hi"}\n```'), { reply: 'hi' });
  assert.deepEqual(parseJsonLoose('好的，结果如下：{"reply":"hi"} 以上。'), { reply: 'hi' });
  assert.equal(parseJsonLoose('not json at all'), null);
  assert.equal(parseJsonLoose(''), null);
  assert.equal(parseJsonLoose(null), null);
});

test('缺密钥时启动即失败，且不发任何网络请求', () => {
  let called = 0;
  assert.throws(
    () => createEngineLlm({ LLM_PROVIDER: 'zhipu' }, { fetchImpl: async () => { called += 1; } }),
    /ZHIPU_API_KEY is required/
  );
  assert.equal(called, 0);
});

test('registry + overrides：把某个用途路由到动态 provider，默认 provider 不变', () => {
  const llm = createEngineLlm(
    {
      LLM_PROVIDER: 'zhipu',
      ZHIPU_API_KEY: 'test-key-0123456789',
      LLM_API_KEY_OPENROUTER: 'ok-key-0123456789',
      LLM_ALLOW_UNREGISTERED_MODELS: 'true'
    },
    {
      registry: [{ name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', is_active: true }],
      overrides: { routes: { dialogue: { provider: 'openrouter', model: 'some/model' } } }
    }
  );
  const described = llm.describe();
  assert.equal(described.provider, 'zhipu');
  assert.deepEqual(described.routes.dialogue, { provider: 'openrouter', model: 'some/model' });
});

test('registry：动态 provider 缺 base_url（registry 与 env 都没有）时报错', () => {
  assert.throws(
    () => createEngineLlm(
      { LLM_PROVIDER: 'zhipu', ZHIPU_API_KEY: 'test-key-0123456789', LLM_API_KEY_OPENROUTER: 'ok-key-0123456789', LLM_ALLOW_UNREGISTERED_MODELS: 'true' },
      {
        registry: [{ name: 'openrouter', base_url: null, is_active: true }],
        overrides: { routes: { dialogue: { provider: 'openrouter', model: 'some/model' } } }
      }
    ),
    /LLM_BASE_URL_OPENROUTER is required/
  );
});

test('complete：注入 fetchImpl，校验 URL/鉴权/请求体与返回契约', async () => {
  const requests = [];
  const llm = createEngineLlm(ENV, {
    fetchImpl: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return zhipuResponse('{"reply":"很高兴认识你","extractedFields":{}}');
    }
  });

  const result = await llm.complete({
    purpose: 'onboarding_turn',
    system: '你是资料收集助手',
    messages: [{ role: 'user', content: '我在上海做产品经理' }],
    responseFormat: 'json',
    temperature: 0.4,
    maxTokens: 700
  });

  assert.equal(requests.length, 1);
  const sent = requests[0];
  assert.ok(String(sent.url).endsWith('/chat/completions'), String(sent.url));
  assert.equal(sent.init.method, 'POST');
  assert.equal(sent.init.headers.Authorization, 'Bearer test-key-0123456789');
  assert.equal(sent.body.messages[0].role, 'system');
  assert.equal(sent.body.messages[0].content, '你是资料收集助手');
  assert.equal(sent.body.messages[1].content, '我在上海做产品经理');
  assert.equal(sent.body.temperature, 0.4);
  assert.equal(sent.body.max_tokens, 700);
  assert.deepEqual(sent.body.response_format, { type: 'json_object' });

  assert.equal(result.text, '{"reply":"很高兴认识你","extractedFields":{}}');
  assert.deepEqual(result.json, { reply: '很高兴认识你', extractedFields: {} });
  assert.equal(result.model, 'glm-4-flash');
  assert.equal(result.usage.total_tokens, 30);
  assert.equal(llm.provider, 'zhipu');
});

test('complete：模型输出带围栏时仍能解析出 json', async () => {
  const llm = createEngineLlm(ENV, {
    fetchImpl: async () => zhipuResponse('```json\n{"criteria":["C02"]}\n```')
  });
  const result = await llm.complete({
    purpose: 'dialogue.criteria_plan',
    messages: [{ role: 'user', content: '请排序判据' }]
  });
  assert.deepEqual(result.json, { criteria: ['C02'] });
});

test('env-file：解析注释/引号/空行，缺文件返回空对象', () => {
  const parsed = parseEnvText([
    '# comment',
    '',
    'ZHIPU_API_KEY=abc123',
    'QUOTED="hello world"',
    "SINGLE='x'",
    'not a line',
    '1BAD=x',
    'SPACED = value '
  ].join('\r\n'));
  assert.equal(parsed.ZHIPU_API_KEY, 'abc123');
  assert.equal(parsed.QUOTED, 'hello world');
  assert.equal(parsed.SINGLE, 'x');
  assert.equal(parsed['1BAD'], undefined);
  assert.equal(parsed.SPACED, 'value');

  const missing = loadEnvFile('Z:\\definitely\\missing\\.env');
  assert.equal(Object.keys(missing).length, 0);
});
