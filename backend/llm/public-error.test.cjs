'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { toPublicError } = require('./public-error.cjs');
const { loadConfig } = require('./config.cjs');
const { createClient, LlmError } = require('./client.cjs');
const { createUsageTracker } = require('./usage.cjs');

const KEY = 'test-key-not-real';

/** assert.throws / assert.rejects 不返回错误对象，这里自己抓。 */
function capture(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the function to throw');
}

async function captureAsync(fn) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

// ---------------------------------------------------------------------------
// 白名单契约：对外 message 只由本层模板 + 白名单 token 组成
// ---------------------------------------------------------------------------

test('对外 message 的主体来自本层模板，不是原始错误文本', () => {
  const view = toPublicError(new Error('[llm/config] ZHIPU_API_KEY is required to use provider "zhipu"'));
  assert.equal(view.kind, 'config');
  assert.equal(view.retryable, false);
  assert.match(view.message, /^LLM 配置校验失败/);
  // 原始散文不原样透出
  assert.equal(view.message.includes('is required to use provider'), false);
  // 白名单 token 保留，运维才知道改哪个
  assert.match(view.message, /ZHIPU_API_KEY/);
  assert.match(view.message, /zhipu/);
});

test('内部文件路径与文件名一律不出现（抹除式漏一个就泄露，白名单不会）', () => {
  const error = capture(() =>
    loadConfig({ ZHIPU_API_KEY: KEY, LLM_MODEL_DIALOGUE: 'gpt-4o' })
  );
  const view = toPublicError(error);

  assert.equal(view.kind, 'config');
  assert.equal(view.message.includes('models.cjs'), false);
  assert.equal(view.message.includes('backend/llm'), false);
  assert.equal(view.message.includes('.cjs'), false);
  // 白名单保留：环境变量名 + 未登记的 model id（形状受限）
  // 注意：提示里会列举全部已登记 id，回到 12 个 token 上限时 gpt-4o 可能被挤掉 ——
  // 这是「信息变少」而不是泄露，所以不能断言它一定出现。这里断言的是变量名与开关名。
  assert.match(view.message, /LLM_MODEL_DIALOGUE/);
  assert.match(view.message, /LLM_ALLOW_UNREGISTERED_MODELS/);
});

test('绝对路径（posix 与 windows 两种形式）都不出现', () => {
  const posix = toPublicError(
    new Error('[llm/config] something failed in /srv/app/backend/llm/config.cjs at line 3')
  );
  assert.equal(posix.message.includes('/srv/app'), false);
  assert.equal(posix.message.includes('srv'), false);
  assert.equal(posix.message.includes('app'), false);
  assert.equal(posix.message.includes('.cjs'), false);

  const windows = toPublicError(
    new Error('[llm/config] something failed in D:\\Users\\ops\\backend\\llm\\config.cjs')
  );
  assert.equal(windows.message.includes('D:\\'), false);
  assert.equal(windows.message.includes('Users'), false);
  assert.equal(windows.message.includes('ops'), false);
});

test('URL 不出现：主机名与端口都拿不到', () => {
  const error = capture(() =>
    loadConfig({
      ZHIPU_API_KEY: KEY,
      ZHIPU_BASE_URL: 'http://internal-llm.corp.example.com:8080/v1',
    })
  );
  const view = toPublicError(error);
  assert.equal(view.message.includes('internal-llm.corp.example.com'), false);
  assert.equal(view.message.includes('example.com'), false);
  assert.equal(view.message.includes('8080'), false);
  assert.equal(view.message.includes('http'), false);
  // 环境变量名保留
  assert.match(view.message, /ZHIPU_BASE_URL/);
});

test('带点的 token（主机名 / 文件名）被形状规则挡住，无点的 model id 通过', () => {
  const leaky = toPublicError(
    new Error('[llm/config] host internal-llm.corp.example.com and file models.cjs and id gpt-4o')
  );
  assert.equal(leaky.message.includes('internal-llm'), false);
  assert.equal(leaky.message.includes('example.com'), false);
  assert.equal(leaky.message.includes('models.cjs'), false);
  assert.match(leaky.message, /gpt-4o/);
});

test('已登记的 endpoint 相对值不被误伤', () => {
  const view = toPublicError(new Error('endpoint "chat/completions" not in (chat/completions, embeddings)'));
  // 固定模板里没有 <内部路径> 之类的占位符 —— 白名单方案不需要占位符
  assert.equal(view.message.includes('<内部路径>'), false);
  assert.equal(view.message.includes('<地址>'), false);
  assert.equal(view.message.includes('<内部文件>'), false);
  // 'chat/completions' 与 'embeddings' 都在受控词表（ENDPOINT_VALUES）里，
  // 是公开 API 相对路径、不是内部路径，必须原样保留
  assert.match(view.message, /chat\/completions/);
  assert.match(view.message, /embeddings/);
});

test('HTTP 状态码这类纯整数被保留', () => {
  const view = toPublicError(new LlmError('client_error', 'upstream returned HTTP 400 bad request'));
  assert.match(view.message, /400/);
  assert.equal(view.kind, 'client_error');
});

test('maps LlmError kinds and marks retryability', () => {
  const cases = [
    ['timeout', false],
    ['rate_limited', true],
    ['server_error', true],
    ['network', true],
    ['client_error', false],
    ['invalid_response', false],
    ['unknown_model', false],
    ['budget_exceeded', false],
    ['config', false],
  ];
  for (const [kind, retryable] of cases) {
    const view = toPublicError(new LlmError(kind, `${kind} happened`));
    assert.equal(view.kind, kind);
    assert.equal(view.retryable, retryable, `${kind} retryable`);
  }
});

test('never leaks a stack, a cause chain, or a structured secret', () => {
  const error = new LlmError('server_error', 'upstream failed', {
    status: 503,
    body: { secret: 'do-not-leak' },
    cause: new Error('inner'),
  });
  error.stack = 'Error: upstream failed\n    at /srv/app/backend/llm/client.cjs:120:15';
  const view = toPublicError(error);

  const serialised = JSON.stringify(view);
  assert.equal(serialised.includes('do-not-leak'), false);
  assert.equal(serialised.includes('inner'), false);
  assert.equal(serialised.includes('at /srv'), false);
  assert.equal(serialised.includes('.cjs:120'), false);
  assert.equal(serialised.includes('upstream failed'), false);
  assert.deepEqual(Object.keys(view).sort(), ['kind', 'message', 'retryable']);
});

test('即使有人把 api key 写进 message，也只回显受控 token，不回显 key 值', () => {
  const view = toPublicError(
    new Error('[llm/config] ZHIPU_API_KEY=sk-live-abcdef123456 is invalid')
  );
  assert.match(view.message, /ZHIPU_API_KEY/);
  assert.equal(view.message.includes('sk-live-abcdef123456'), false);
  assert.equal(view.message.includes('abcdef123456'), false);
  assert.deepEqual(Object.keys(view).sort(), ['kind', 'message', 'retryable']);
});

test('白名单提取不到任何 token 时，退回纯模板（保守而非原样透出）', () => {
  const view = toPublicError(new Error('totally opaque internal failure'));
  assert.equal(view.kind, 'internal');
  assert.equal(view.message, 'LLM 层内部错误');
});

test('falls back safely for non-Error and empty inputs', () => {
  assert.deepEqual(toPublicError(undefined), {
    kind: 'internal',
    message: 'LLM 层内部错误',
    retryable: false,
  });
  assert.equal(toPublicError(null).kind, 'internal');
  assert.equal(toPublicError('a string').message, 'LLM 层内部错误');
  assert.equal(toPublicError(new Error('')).message, 'LLM 层内部错误');
  assert.equal(toPublicError({}).kind, 'internal');
  // 未知 kind 归为 internal，不原样透出
  assert.equal(toPublicError({ kind: 'made_up', message: 'x' }).kind, 'internal');
  assert.equal(toPublicError({ kind: 'made_up', message: 'x' }).message, 'LLM 层内部错误');
});

test('a usage tracker failure is reported without internal detail', async () => {
  const tracker = createUsageTracker({
    sink: async () => {
      throw new Error('db down at /srv/app/backend/admin/llm-bridge.cjs');
    },
  });
  const error = await captureAsync(() =>
    tracker.record({
      purpose: 'dialogue',
      provider: 'zhipu',
      model: 'glm-4-air-250414',
      endpoint: 'chat/completions',
      status: 'ok',
      promptTokens: 1,
      completionTokens: 1,
      latencyMs: 1,
      attempts: 1,
    })
  );
  const view = toPublicError(error);
  assert.equal(view.message.includes('/srv/app'), false);
  assert.equal(view.message.includes('llm-bridge.cjs'), false);
  assert.equal(view.message.includes('db down'), false);
  assert.equal(view.message, 'LLM 层内部错误');
});

test('a client error surfaces a sanitized message', async () => {
  const config = loadConfig({ ZHIPU_API_KEY: KEY, LLM_MAX_RETRIES: '0' });
  const client = createClient(config, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: 'bad request' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    sleep: async () => {},
  });
  const error = await captureAsync(() =>
    client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] })
  );
  const view = toPublicError(error);
  assert.equal(view.kind, 'client_error');
  assert.equal(view.retryable, false);
  assert.match(view.message, /^上游拒绝了请求（HTTP 4xx）/);
  assert.match(view.message, /400/);
  assert.equal(view.message.includes('bad request'), false);
});

test('admin-ui 报的缺口已闭合：非 .cjs 扩展名的相对路径同样不泄露', () => {
  // admin-ui 实测发现旧版（抹除式）的模块名规则只认 `.cjs`，`./rel/y.js` 会原样透出。
  // 白名单式从根上不存在这个缺口：含 `/` 或 `.` 的 token 整块被拒，与扩展名无关。
  // 这里锁住 admin-ui 报的那个**具体 case**，防止将来退回抹除式时缺口复活。
  const reported = toPublicError(new Error('See `./rel/y.js`'));
  assert.equal(reported.message.includes('y.js'), false);
  assert.equal(reported.message.includes('rel'), false);
  assert.equal(reported.message.includes('./'), false);
  // 无 [llm/config] 前缀 → kind 归为 internal，退回纯模板（保守而非原样透出）
  assert.equal(reported.message, 'LLM 层内部错误');

  // 其它扩展名一并覆盖
  for (const ext of ['js', 'mjs', 'cjs', 'ts', 'json', 'sql', 'env', 'py']) {
    for (const prefix of ['./rel/', '../up/', 'rel/', '/abs/']) {
      const view = toPublicError(new Error(`[llm/config] failed at ${prefix}y.${ext}`));
      assert.equal(
        view.message.includes(`.${ext}`),
        false,
        `${prefix}y.${ext} must not leak`
      );
      assert.equal(view.message.includes('rel'), false, `${prefix}y.${ext} must not leak`);
    }
  }
});

test('token 数量有上限，避免把整张模型表塞进前端响应', () => {
  const many = Array.from({ length: 50 }, (_, i) => `model-${i}`).join(' ');
  const view = toPublicError(new Error(`[llm/config] ${many}`));
  const tokenCount = (view.message.match(/、/g) || []).length + 1;
  assert.ok(tokenCount <= 12, `expected <= 12 tokens, got ${tokenCount}`);
});
