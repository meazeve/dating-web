'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('./config.cjs');
const { createClient, LlmError, ERROR_KINDS, classifyStatus, parseRetryAfterMs, isRetryable } = require('./client.cjs');
const { createUsageTracker } = require('./usage.cjs');

const KEY = 'test-key-not-real';

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function chatPayload(overrides = {}) {
  return {
    id: 'chatcmpl-test',
    model: 'glm-4-flash-250414',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    ...overrides,
  };
}

function embeddingPayload() {
  return {
    id: 'emb-test',
    model: 'embedding-3',
    data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
    usage: { prompt_tokens: 8, completion_tokens: 0, total_tokens: 8 },
  };
}

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url: String(url), options, body: JSON.parse(options.body) });
    return handler(calls.length, url, options);
  };
  impl.calls = calls;
  return impl;
}

function makeClient(extraEnv = {}, deps = {}) {
  const config = loadConfig({ ZHIPU_API_KEY: KEY, ...extraEnv });
  const delays = [];
  const client = createClient(config, {
    sleep: async ms => { delays.push(ms); },
    now: () => 1_700_000_000_000,
    random: () => 0,
    ...deps,
  });
  return { config, client, delays };
}

test('a normal chat call returns content, hits the right url and records usage', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatPayload({ model: 'glm-4-air-250414' })));
  const usage = createUsageTracker();
  const { client } = makeClient({}, { fetchImpl, usage });

  const result = await client.chat({
    purpose: 'dialogue',
    messages: [{ role: 'user', content: 'hi' }],
    userId: 'user-42',
  });

  assert.equal(result.content, 'hello');
  assert.equal(result.model, 'glm-4-air-250414');
  assert.equal(result.provider, 'zhipu');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.usage.promptTokens, 100);
  assert.equal(result.usage.completionTokens, 50);
  assert.equal(result.usage.totalTokens, 150);
  assert.equal(result.attempts, 1);
  assert.match(result.requestId, /^[0-9a-f-]{36}$/, 'a UUID request id must be generated');

  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(call.options.headers['Content-Type'], 'application/json');
  // 默认 dialogue 档位是 glm-4-air-250414（team-lead 2026-12-04 拍板）
  assert.equal(call.body.model, 'glm-4-air-250414');
  assert.deepEqual(call.body.messages, [{ role: 'user', content: 'hi' }]);
  assert.ok(call.options.signal instanceof AbortSignal, 'must pass an AbortSignal for the timeout');

  const entries = usage.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].purpose, 'dialogue');
  assert.equal(entries[0].status, 'ok');
  assert.equal(entries[0].totalTokens, 150);
  // 150 token × ¥0.5 / 百万 = 0.000075
  assert.equal(entries[0].costCny, 0.000075);
  assert.equal(entries[0].priced, true);
  assert.equal(entries[0].attempts, 1);
  assert.equal(entries[0].userId, 'user-42');
  assert.equal(entries[0].requestId, result.requestId);
  assert.equal(entries[0].providerRequestId, 'chatcmpl-test');
});

test('purpose routing sends the configured model, and json mode sets response_format', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatPayload()));
  const { client } = makeClient({ LLM_MODEL_EXTRACT: 'glm-4-air-250414' }, { fetchImpl });

  await client.chat({
    purpose: 'extract',
    messages: [{ role: 'user', content: 'profile text' }],
    responseFormat: 'json',
    temperature: 0,
    maxTokens: 512,
  });

  const body = fetchImpl.calls[0].body;
  assert.equal(body.model, 'glm-4-air-250414');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 512);
});

test('embeddings hit the embeddings endpoint and return vectors', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(embeddingPayload()));
  const usage = createUsageTracker();
  const { client } = makeClient({}, { fetchImpl, usage });

  const result = await client.embed({ input: '你好', dimensions: 1024 });

  assert.deepEqual(result.vectors, [[0.1, 0.2, 0.3]]);
  assert.equal(result.model, 'embedding-3');
  assert.equal(fetchImpl.calls[0].url, 'https://open.bigmodel.cn/api/paas/v4/embeddings');
  assert.equal(fetchImpl.calls[0].body.model, 'embedding-3');
  assert.equal(fetchImpl.calls[0].body.input, '你好');
  assert.equal(fetchImpl.calls[0].body.dimensions, 1024);
  // 8 prompt tokens × ¥0.5 / 百万 = 0.000004
  assert.equal(usage.entries()[0].costCny, 0.000004);
});

test('a timeout is classified as timeout and is NOT retried', async () => {
  const calls = [];
  const hangingFetch = (url, options) => {
    calls.push(url);
    return new Promise((_, reject) => {
      // AbortSignal.timeout() 的定时器是 unref 的，这里用一个 ref 的定时器把事件循环撑住，
      // 否则进程会先退出；同时它也是「abort 一直没发生」的兜底断言。
      const keepAlive = setTimeout(
        () => reject(new Error('fake fetch was never aborted')),
        2000
      );
      options.signal.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(options.signal.reason);
      });
    });
  };
  const usage = createUsageTracker();
  const { client } = makeClient({ LLM_TIMEOUT_MS: '25' }, { fetchImpl: hangingFetch, usage });

  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => {
      assert.ok(error instanceof LlmError);
      assert.equal(error.kind, 'timeout');
      assert.equal(error.attempts, 1);
      return true;
    }
  );
  assert.equal(calls.length, 1, 'timeout must not be retried');
  const entries = usage.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'error');
  assert.equal(entries[0].errorKind, 'timeout');
  assert.equal(entries[0].costCny, null, 'a timed-out call may still have been billed upstream');
});

test('429 is retried with Retry-After honoured, then succeeds', async () => {
  const fetchImpl = fakeFetch(attempt =>
    attempt === 1
      ? jsonResponse({ error: { message: 'rate limited' } }, 429, { 'retry-after': '2' })
      : jsonResponse(chatPayload())
  );
  const usage = createUsageTracker();
  const { client, delays } = makeClient({}, { fetchImpl, usage });

  const result = await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });

  assert.equal(result.content, 'hello');
  assert.equal(result.attempts, 2);
  assert.equal(fetchImpl.calls.length, 2);
  assert.deepEqual(delays, [2000], 'Retry-After: 2 must be honoured');
  assert.equal(usage.entries()[0].attempts, 2);
  assert.equal(usage.entries()[0].status, 'ok');
});

test('429 that never clears exhausts the retries and throws rate_limited', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ error: { message: 'slow down' } }, 429));
  const usage = createUsageTracker();
  const { client, delays } = makeClient({ LLM_MAX_RETRIES: '2' }, { fetchImpl, usage });

  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => {
      assert.equal(error.kind, 'rate_limited');
      assert.equal(error.status, 429);
      assert.equal(error.attempts, 3);
      return true;
    }
  );
  assert.equal(fetchImpl.calls.length, 3, 'initial attempt + 2 retries');
  assert.equal(delays.length, 2);
  assert.equal(usage.entries()[0].errorKind, 'rate_limited');
  assert.equal(usage.entries()[0].attempts, 3);
});

test('4xx is never retried', async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const fetchImpl = fakeFetch(() => jsonResponse({ error: { message: 'bad request' } }, status));
    const { client, delays } = makeClient({}, { fetchImpl });
    await assert.rejects(
      () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
      error => {
        assert.equal(error.kind, 'client_error', `status ${status}`);
        assert.equal(error.status, status);
        assert.equal(error.attempts, 1);
        return true;
      }
    );
    assert.equal(fetchImpl.calls.length, 1, `status ${status} must not be retried`);
    assert.equal(delays.length, 0);
  }
});

test('5xx is retried with exponential backoff and then succeeds', async () => {
  const fetchImpl = fakeFetch(attempt =>
    attempt <= 2 ? jsonResponse({ error: { message: 'boom' } }, 503) : jsonResponse(chatPayload())
  );
  const { client, delays } = makeClient({ LLM_MAX_RETRIES: '2' }, { fetchImpl });

  const result = await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });

  assert.equal(result.attempts, 3);
  assert.equal(fetchImpl.calls.length, 3);
  assert.deepEqual(delays, [500, 1000], 'exponential backoff with jitter pinned to 0');
});

test('network errors are retried, then surfaced as network', async () => {
  const fetchImpl = fakeFetch(attempt => {
    if (attempt === 1) throw new TypeError('fetch failed');
    return jsonResponse(chatPayload());
  });
  const { client } = makeClient({}, { fetchImpl });
  const result = await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.attempts, 2);

  const alwaysFailing = fakeFetch(() => {
    throw new TypeError('fetch failed');
  });
  const second = makeClient({ LLM_MAX_RETRIES: '1' }, { fetchImpl: alwaysFailing });
  await assert.rejects(
    () => second.client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => {
      assert.equal(error.kind, 'network');
      assert.equal(error.attempts, 2);
      return true;
    }
  );
});

test('LLM_MAX_RETRIES=0 disables retries entirely', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ error: { message: 'boom' } }, 500));
  const { client } = makeClient({ LLM_MAX_RETRIES: '0' }, { fetchImpl });
  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => error.kind === 'server_error' && error.attempts === 1
  );
  assert.equal(fetchImpl.calls.length, 1);
});

test('a 200 response with an unusable body is invalid_response and is not retried', async () => {
  const missingChoices = fakeFetch(() => jsonResponse({ id: 'x', usage: { prompt_tokens: 1 } }));
  const usage = createUsageTracker();
  const first = makeClient({}, { fetchImpl: missingChoices, usage });
  await assert.rejects(
    () => first.client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => error.kind === 'invalid_response' && error.attempts === 1
  );
  assert.equal(missingChoices.calls.length, 1);
  assert.equal(usage.entries()[0].errorKind, 'invalid_response');

  const notJson = fakeFetch(() => new Response('<html>gateway</html>', { status: 200 }));
  const second = makeClient({}, { fetchImpl: notJson });
  await assert.rejects(
    () => second.client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => error.kind === 'invalid_response'
  );
  assert.equal(notJson.calls.length, 1);
});

test('unknown model id fails before any request is sent', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatPayload()));
  const { client } = makeClient({}, { fetchImpl });
  await assert.rejects(
    () =>
      client.chat({
        purpose: 'dialogue',
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    error => {
      assert.equal(error.kind, 'unknown_model');
      return true;
    }
  );
  assert.equal(fetchImpl.calls.length, 0, 'must not spend money on an unknown model');
});

test('an unregistered model is allowed only when the opt-in flag is set', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatPayload({ model: 'my-local-model' })));
  const usage = createUsageTracker();
  const { client } = makeClient(
    { LLM_ALLOW_UNREGISTERED_MODELS: 'true' },
    { fetchImpl, usage }
  );
  const result = await client.chat({
    purpose: 'dialogue',
    model: 'my-local-model',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(result.model, 'my-local-model');
  assert.equal(usage.entries()[0].costCny, null, 'unpriced calls must not be recorded as free');
  assert.equal(usage.entries()[0].priced, false);
});

test('no budget cap never trips the breaker', async () => {
  const fetchImpl = fakeFetch(() =>
    jsonResponse(chatPayload({ usage: { prompt_tokens: 900_000, completion_tokens: 100_000, total_tokens: 1_000_000 } }))
  );
  const usage = createUsageTracker({ budgetCny: null });
  const { client } = makeClient({ LLM_MODEL_DIALOGUE: 'glm-4-plus' }, { fetchImpl, usage });

  for (let i = 0; i < 3; i += 1) {
    await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  }
  assert.equal(usage.totalCostCny(), 15);
  assert.equal(usage.isOverBudget(), false);
  assert.equal(fetchImpl.calls.length, 3, 'unlimited budget must not block calls');
});

test('a configured budget blocks the call before any request is sent', async () => {
  const fetchImpl = fakeFetch(() =>
    jsonResponse(chatPayload({ usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 } }))
  );
  const usage = createUsageTracker({ budgetCny: 5 });
  const { client } = makeClient({ LLM_MODEL_DIALOGUE: 'glm-4-plus' }, { fetchImpl, usage });

  await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(usage.totalCostCny(), 5);
  assert.equal(fetchImpl.calls.length, 1);

  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => {
      assert.equal(error.kind, 'budget_exceeded');
      assert.equal(error.attempts, 0);
      return true;
    }
  );
  assert.equal(fetchImpl.calls.length, 1, 'the breaker must stop the request before spending');
  assert.equal(usage.remainingBudgetCny(), 0);
});

test('provider switching changes base url, key and routed models', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatPayload({ model: 'deepseek-flash' })));
  const config = loadConfig({
    LLM_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: 'test-key-not-real-deepseek',
    LLM_MODEL_DEFAULT: 'deepseek-flash',
    // deepseek 没有已登记的 embedding 模型
    LLM_MODEL_EMBEDDING: 'some-deepseek-embedding',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
  });
  const usage = createUsageTracker();
  const client = createClient(config, { fetchImpl, sleep: async () => {}, usage });

  await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(fetchImpl.calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(fetchImpl.calls[0].options.headers.Authorization, 'Bearer test-key-not-real-deepseek');
  assert.equal(fetchImpl.calls[0].body.model, 'deepseek-flash');
  // 150 token：输入 100 × ¥2/M = 0.0002，输出 50 × ¥8/M = 0.0004 → 0.0006
  assert.equal(usage.entries()[0].costCny, 0.0006);
  assert.equal(usage.entries()[0].priced, true);

  const localFetch = fakeFetch(() => jsonResponse(chatPayload({ model: 'qwen2.5:7b' })));
  const localConfig = loadConfig({
    LLM_PROVIDER: 'local',
    LOCAL_LLM_BASE_URL: 'http://127.0.0.1:11434/v1',
    LLM_MODEL_DEFAULT: 'qwen2.5:7b',
    LLM_MODEL_EMBEDDING: 'bge-m3',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
  });
  const localUsage = createUsageTracker();
  const localClient = createClient(localConfig, {
    fetchImpl: localFetch,
    sleep: async () => {},
    usage: localUsage,
  });
  await localClient.chat({ purpose: 'reason_card', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(localFetch.calls[0].url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(localFetch.calls[0].options.headers.Authorization, undefined, 'local needs no key');
  assert.equal(localFetch.calls[0].body.model, 'qwen2.5:7b');
  // 本地模型未登记价格 → cost_cny 必须是 null，不是 0
  assert.equal(localUsage.entries()[0].costCny, null);
  assert.equal(localUsage.entries()[0].priced, false);
});

test('deprecated deepseek ids are refused before any request is sent', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatPayload()));
  const config = loadConfig({
    LLM_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: 'test-key-not-real-deepseek',
    LLM_MODEL_DEFAULT: 'deepseek-flash',
    LLM_MODEL_EMBEDDING: 'some-deepseek-embedding',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
  });
  const client = createClient(config, { fetchImpl, sleep: async () => {} });
  await assert.rejects(
    () =>
      client.chat({
        purpose: 'dialogue',
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    error => {
      assert.equal(error.kind, 'unknown_model');
      assert.match(error.message, /Use "deepseek-flash"/);
      return true;
    }
  );
  assert.equal(fetchImpl.calls.length, 0, 'a deprecated id must not cost money');
});

test('misuse is rejected before any request', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatPayload()));
  const { client } = makeClient({}, { fetchImpl });

  await assert.rejects(
    () => client.chat({ purpose: 'embedding', messages: [{ role: 'user', content: 'x' }] }),
    /is not a chat purpose/
  );
  await assert.rejects(() => client.chat({ purpose: 'dialogue', messages: [] }), /non-empty messages/);
  await assert.rejects(() => client.embed({ input: '' }), /requires a non-empty string/);
  await assert.rejects(() => client.embed({ input: [] }), /requires a non-empty string/);
  await assert.rejects(() => client.embed({ input: ['ok', 42] }), /requires a non-empty string/);
  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'x' }], maxTokens: 999_999 }),
    /exceeds maxOutputTokens/
  );
  await assert.rejects(
    () => client.chat({ purpose: 'nope', messages: [{ role: 'user', content: 'x' }] }),
    /Unknown purpose/
  );
  assert.equal(fetchImpl.calls.length, 0);
});

test('the total timeout caps first attempt plus all retries plus backoff', async () => {
  // 单次尝试给足 5s，但总上限只有 1000ms；429 的 Retry-After 要 2s，
  // 退避就已经超出总预算 —— 必须直接按 timeout 失败，而不是再开一次注定跑不完的尝试。
  let clock = 0;
  const delays = [];
  const fetchImpl = fakeFetch(() =>
    jsonResponse({ error: { message: 'rate limited' } }, 429, { 'retry-after': '2' })
  );
  const usage = createUsageTracker();
  const { client } = makeClient(
    { LLM_TIMEOUT_MS: '5000', LLM_TOTAL_TIMEOUT_MS: '1000', LLM_MAX_RETRIES: '5' },
    {
      fetchImpl,
      usage,
      now: () => clock,
      sleep: async ms => {
        delays.push(ms);
        clock += ms;
      },
    }
  );

  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => {
      assert.equal(error.kind, 'timeout');
      assert.match(error.message, /exceeded the total timeout of 1000ms/);
      return true;
    }
  );
  assert.equal(fetchImpl.calls.length, 1, 'must not start a retry that cannot finish in time');
  assert.deepEqual(delays, [], 'must not sleep past the total budget');
  const entry = usage.entries()[0];
  assert.equal(entry.status, 'error');
  assert.equal(entry.errorKind, 'timeout');
  assert.equal(entry.costCny, null);
});

test('the total timeout fires when retries and backoff add up past the budget', async () => {
  // 每次 500 立即返回，退避 500ms：总上限 1200ms 只够 2 次尝试 + 1 次退避
  let clock = 0;
  const delays = [];
  const fetchImpl = fakeFetch(() => jsonResponse({ error: { message: 'boom' } }, 503));
  const { client } = makeClient(
    { LLM_TIMEOUT_MS: '5000', LLM_TOTAL_TIMEOUT_MS: '1200', LLM_MAX_RETRIES: '5' },
    {
      fetchImpl,
      now: () => clock,
      random: () => 0,
      sleep: async ms => {
        delays.push(ms);
        clock += ms;
      },
    }
  );

  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => error.kind === 'timeout'
  );
  // t=0 尝试1 → 退避500 → t=500 尝试2 → 退避1000 超出剩余 700 → 停
  assert.equal(fetchImpl.calls.length, 2);
  assert.deepEqual(delays, [500]);
});

test('the total timeout does not fire when the call finishes in time', async () => {
  let clock = 0;
  const fetchImpl = fakeFetch(attempt =>
    attempt === 1
      ? jsonResponse({ error: { message: 'boom' } }, 503)
      : jsonResponse(chatPayload())
  );
  const { client } = makeClient(
    { LLM_TIMEOUT_MS: '5000', LLM_TOTAL_TIMEOUT_MS: '8000', LLM_MAX_RETRIES: '2' },
    {
      fetchImpl,
      now: () => clock,
      random: () => 0,
      sleep: async ms => {
        clock += ms;
      },
    }
  );
  const result = await client.chat({
    purpose: 'dialogue',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(result.content, 'hello');
  assert.equal(result.attempts, 2);
});

test('the per-attempt timeout is clipped by the remaining total budget', async () => {
  // 单次 8000ms，但总预算只剩 60ms → 本次尝试必须在 ~60ms 时被 abort
  const fetchImpl = (url, options) =>
    new Promise((_, reject) => {
      const keepAlive = setTimeout(() => reject(new Error('never aborted')), 2000);
      options.signal.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(options.signal.reason);
      });
    });
  const { client } = makeClient(
    { LLM_TIMEOUT_MS: '8000', LLM_TOTAL_TIMEOUT_MS: '60' },
    { fetchImpl }
  );
  const startedAt = Date.now();
  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => error.kind === 'timeout'
  );
  assert.ok(Date.now() - startedAt < 1000, 'must abort on the total budget, not the 8s attempt budget');
});

test('deepseek cache-hit tokens are recorded but never change the cost', async () => {
  const fetchImpl = fakeFetch(() =>
    jsonResponse(
      chatPayload({
        model: 'deepseek-flash',
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 1_000_000,
          total_tokens: 2_000_000,
          prompt_cache_hit_tokens: 900_000,
          prompt_cache_miss_tokens: 100_000,
        },
      })
    )
  );
  const config = loadConfig({
    LLM_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: 'test-key-not-real-deepseek',
    LLM_MODEL_DEFAULT: 'deepseek-flash',
    LLM_MODEL_EMBEDDING: 'some-deepseek-embedding',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
  });
  const usage = createUsageTracker();
  const client = createClient(config, { fetchImpl, sleep: async () => {}, usage });

  const result = await client.chat({
    purpose: 'dialogue',
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(result.usage.promptCacheHitTokens, 900_000);
  assert.equal(result.usage.promptCacheMissTokens, 100_000);
  const entry = usage.entries()[0];
  assert.equal(entry.promptCacheHitTokens, 900_000);
  // 输入一律按缓存未命中 ¥2/M，输出 ¥8/M → 2 + 8 = 10
  // 若按命中价算会是 0.04*0.9 + 2*0.1 + 8 = 8.236 —— 必须不是这个数
  assert.equal(entry.costCny, 10);
});

test('total_tokens is always prompt + completion so the ledger constraint holds', async () => {
  // provider 报的 total_tokens 与 prompt+completion 不一致（数据质量问题）
  const fetchImpl = fakeFetch(() =>
    jsonResponse(
      chatPayload({
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 999 },
      })
    )
  );
  const usage = createUsageTracker();
  const { client } = makeClient({}, { fetchImpl, usage });

  const result = await client.chat({
    purpose: 'dialogue',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(result.usage.totalTokens, 150, 'must be derived, not trusted');
  assert.equal(result.usage.reportedTotalTokens, 999, 'the reported value is kept for triage');
  const entry = usage.entries()[0];
  assert.equal(entry.totalTokens, 150);
  assert.equal(entry.reportedTotalTokens, 999);
  assert.equal(entry.totalTokens, entry.promptTokens + entry.completionTokens);
});

test('every errorKind this layer can record is inside the p3_admin whitelist', async () => {
  // db-auth 的 check 约束白名单（supabase/p3_admin/001_admin.sql）
  const WHITELIST = [
    'config',
    'unknown_model',
    'budget_exceeded',
    'timeout',
    'rate_limited',
    'client_error',
    'server_error',
    'network',
    'invalid_response',
  ];
  assert.deepEqual([...ERROR_KINDS].sort(), [...WHITELIST].sort(), 'vocabulary must match exactly');

  const recorded = [];
  const collect = () =>
    createUsageTracker({
      sink: async e => {
        recorded.push(e.errorKind);
      },
    });

  const scenarios = [
    // 429 耗尽
    {
      name: 'rate_limited',
      env: { LLM_MAX_RETRIES: '0' },
      fetchImpl: fakeFetch(() => jsonResponse({ error: { message: 'slow' } }, 429)),
    },
    // 4xx
    {
      name: 'client_error',
      env: { LLM_MAX_RETRIES: '0' },
      fetchImpl: fakeFetch(() => jsonResponse({ error: { message: 'bad' } }, 400)),
    },
    // 5xx
    {
      name: 'server_error',
      env: { LLM_MAX_RETRIES: '0' },
      fetchImpl: fakeFetch(() => jsonResponse({ error: { message: 'boom' } }, 500)),
    },
    // 网络错误
    {
      name: 'network',
      env: { LLM_MAX_RETRIES: '0' },
      fetchImpl: fakeFetch(() => {
        throw new TypeError('fetch failed');
      }),
    },
    // 200 但响应体不可用
    {
      name: 'invalid_response',
      env: {},
      fetchImpl: fakeFetch(() => jsonResponse({ id: 'x', usage: {} })),
    },
    // 总时长超限（fetch 挂住，靠 AbortSignal 打断）
    {
      name: 'timeout',
      env: { LLM_TOTAL_TIMEOUT_MS: '30', LLM_TIMEOUT_MS: '30' },
      fetchImpl: (url, options) =>
        new Promise((_, reject) => {
          const keepAlive = setTimeout(() => reject(new Error('never aborted')), 2000);
          options.signal.addEventListener('abort', () => {
            clearTimeout(keepAlive);
            reject(options.signal.reason);
          });
        }),
    },
  ];

  for (const scenario of scenarios) {
    const usage = collect();
    const { client } = makeClient(scenario.env, { fetchImpl: scenario.fetchImpl, usage });
    await assert.rejects(
      () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
      `scenario ${scenario.name} must reject`
    );
  }

  // 无越界值
  for (const kind of recorded) {
    assert.ok(
      WHITELIST.includes(kind),
      `recorded errorKind ${JSON.stringify(kind)} is outside the p3_admin whitelist`
    );
  }
  // 本层实际会写进 llm_usage 的种类
  assert.deepEqual(
    [...new Set(recorded)].sort(),
    ['client_error', 'invalid_response', 'network', 'rate_limited', 'server_error', 'timeout']
  );
});

test('three whitelist kinds are pre-flight rejections that never produce a usage row', async () => {
  // config / unknown_model / budget_exceeded 都在发请求之前就抛错，
  // 没有请求、没有 token、没有可归因的成本 —— 所以本层不写 llm_usage 行。
  // 这不是 bug，但 db-auth / admin-ui 不该为这三种值建看板。
  const fetchImpl = fakeFetch(() => jsonResponse(chatPayload()));
  const usage = createUsageTracker();
  const { client } = makeClient({}, { fetchImpl, usage });

  await assert.rejects(
    () =>
      client.chat({
        purpose: 'dialogue',
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    error => error.kind === 'unknown_model'
  );
  await assert.rejects(
    () => client.chat({ purpose: 'nope', messages: [{ role: 'user', content: 'hi' }] }),
    error => error.kind === 'config'
  );

  assert.equal(fetchImpl.calls.length, 0, 'no request may be sent');
  assert.equal(usage.entries().length, 0, 'no usage row may be written for pre-flight rejections');
});

test('error classification helpers behave as documented', () => {
  assert.equal(classifyStatus(429), 'rate_limited');
  assert.equal(classifyStatus(400), 'client_error');
  assert.equal(classifyStatus(499), 'client_error');
  assert.equal(classifyStatus(500), 'server_error');
  assert.equal(classifyStatus(503), 'server_error');
  assert.equal(classifyStatus(200), 'invalid_response');

  assert.equal(isRetryable('rate_limited'), true);
  assert.equal(isRetryable('server_error'), true);
  assert.equal(isRetryable('network'), true);
  assert.equal(isRetryable('client_error'), false);
  assert.equal(isRetryable('timeout'), false);
  assert.equal(isRetryable('invalid_response'), false);

  assert.equal(parseRetryAfterMs('3', 0), 3000);
  assert.equal(parseRetryAfterMs('999', 0), 30_000, 'capped at 30s');
  assert.equal(parseRetryAfterMs(null, 0), null);
  assert.equal(parseRetryAfterMs('soon', 0), null);
  assert.equal(parseRetryAfterMs('Fri, 04 Dec 2026 00:00:10 GMT', Date.parse('2026-12-04T00:00:00Z')), 10_000);
});

// ---------------------------------------------------------------------------
// 第二道熔断（未计价调用数）在 client 侧的行为
//
// 关键断言：熔断必须在**发请求前**发生 —— fetch 调用 0 次。熔断的意义就是不要再花钱。
// ---------------------------------------------------------------------------

/** 未核价模型的 chat 响应（cost_cny 必然是 null）。 */
function unpricedChatPayload() {
  return chatPayload({ model: 'some-unregistered-model' });
}

test('未设 LLM_BUDGET_MAX_UNPRICED_CALLS 时，未计价调用不熔断（保持既有行为）', async () => {
  const config = loadConfig({
    ZHIPU_API_KEY: KEY,
    LLM_MODEL_DIALOGUE: 'some-unregistered-model',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
    // 故意不设 LLM_BUDGET_MAX_UNPRICED_CALLS
  });
  assert.equal(config.budgetMaxUnpricedCalls, null, '默认空 = 不限制');

  const usage = createUsageTracker({ budgetCny: null, budgetMaxUnpricedCalls: config.budgetMaxUnpricedCalls });
  const fetchImpl = fakeFetch(() => jsonResponse(unpricedChatPayload()));
  const client = createClient(config, { fetchImpl, sleep: async () => {}, usage });

  for (let i = 0; i < 10; i += 1) {
    await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  }

  assert.equal(fetchImpl.calls.length, 10, '未设上限时全部放行');
  assert.equal(usage.unpricedCalls(), 10);
  assert.equal(usage.overBudgetReason(), null);
});

test('设了上限后，第 N+1 次在发请求前被拒（fetch 调用 0 次）', async () => {
  const N = 3;
  const config = loadConfig({
    ZHIPU_API_KEY: KEY,
    LLM_MODEL_DIALOGUE: 'some-unregistered-model',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
    LLM_BUDGET_MAX_UNPRICED_CALLS: String(N),
  });
  assert.equal(config.budgetMaxUnpricedCalls, N);

  const usage = createUsageTracker({
    budgetCny: null,
    budgetMaxUnpricedCalls: config.budgetMaxUnpricedCalls,
  });
  const fetchImpl = fakeFetch(() => jsonResponse(unpricedChatPayload()));
  const client = createClient(config, { fetchImpl, sleep: async () => {}, usage });

  // 前 N 次正常放行
  for (let i = 0; i < N; i += 1) {
    await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  }
  assert.equal(fetchImpl.calls.length, N, `前 ${N} 次放行`);
  assert.equal(usage.unpricedCalls(), N);
  assert.equal(usage.overBudgetReason(), 'unpriced_calls');

  // 第 N+1 次：发请求前被拒
  const callsBefore = fetchImpl.calls.length;
  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    error => {
      assert.equal(error.kind, 'budget_exceeded');
      // 明确说是「未计价调用超限」而不是成本超限，避免运维误判成记账 bug
      assert.match(error.message, /unpriced-call limit exceeded/i);
      assert.match(error.message, /NOT a cost-budget breach/i);
      assert.equal(error.message.includes('cost budget exceeded'), false);
      assert.equal(error.attempts, 0, '没有发出任何尝试');
      return true;
    }
  );
  assert.equal(fetchImpl.calls.length, callsBefore, '熔断后 fetch 必须一次都没被调用');
  assert.equal(usage.unpricedCalls(), N, '被拒的调用不记账');
});

test('成本熔断与未计价熔断互不干扰（client 侧）', async () => {
  // 只设成本上限：未计价调用不熔断
  const costOnlyConfig = loadConfig({
    ZHIPU_API_KEY: KEY,
    LLM_MODEL_DIALOGUE: 'some-unregistered-model',
    LLM_ALLOW_UNREGISTERED_MODELS: 'true',
    LLM_BUDGET_CNY: '0.000001',
  });
  assert.equal(costOnlyConfig.budgetMaxUnpricedCalls, null);
  const costOnlyUsage = createUsageTracker({
    budgetCny: costOnlyConfig.budgetCny,
    budgetMaxUnpricedCalls: costOnlyConfig.budgetMaxUnpricedCalls,
  });
  const costOnlyFetch = fakeFetch(() => jsonResponse(unpricedChatPayload()));
  const costOnlyClient = createClient(costOnlyConfig, {
    fetchImpl: costOnlyFetch,
    sleep: async () => {},
    usage: costOnlyUsage,
  });
  for (let i = 0; i < 5; i += 1) {
    await costOnlyClient.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  }
  assert.equal(costOnlyFetch.calls.length, 5, '未计价调用不触发成本熔断（成本恒为 0）');
  assert.equal(costOnlyUsage.overBudgetReason(), null);

  // 只设未计价上限：成本花光也不熔断
  const unpricedOnlyConfig = loadConfig({
    ZHIPU_API_KEY: KEY,
    LLM_BUDGET_MAX_UNPRICED_CALLS: '100',
  });
  assert.equal(unpricedOnlyConfig.budgetCny, null);
  const unpricedOnlyUsage = createUsageTracker({
    budgetCny: unpricedOnlyConfig.budgetCny,
    budgetMaxUnpricedCalls: unpricedOnlyConfig.budgetMaxUnpricedCalls,
  });
  const pricedFetch = fakeFetch(() => jsonResponse(chatPayload({ model: 'glm-4-plus' })));
  const pricedClient = createClient(unpricedOnlyConfig, {
    fetchImpl: pricedFetch,
    sleep: async () => {},
    usage: unpricedOnlyUsage,
  });
  for (let i = 0; i < 5; i += 1) {
    await pricedClient.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  }
  assert.equal(pricedFetch.calls.length, 5, '已核价调用不触发未计价熔断');
  assert.equal(unpricedOnlyUsage.unpricedCalls(), 0);
  assert.equal(unpricedOnlyUsage.totalCostCny() > 0, true, '确实花了钱');
  assert.equal(unpricedOnlyUsage.overBudgetReason(), null);
});

test('LLM_BUDGET_MAX_UNPRICED_CALLS 的非法值在配置阶段就被拒', () => {
  for (const bad of ['-1', '1.5', 'lots']) {
    assert.throws(
      () => loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_MAX_UNPRICED_CALLS: bad }),
      /LLM_BUDGET_MAX_UNPRICED_CALLS must be a non-negative integer/
    );
  }
  // 空 = 不限制
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_MAX_UNPRICED_CALLS: '' }).budgetMaxUnpricedCalls, null);
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY }).budgetMaxUnpricedCalls, null);
  // 0 是合法值：一次未计价调用都不允许
  assert.equal(loadConfig({ ZHIPU_API_KEY: KEY, LLM_BUDGET_MAX_UNPRICED_CALLS: '0' }).budgetMaxUnpricedCalls, 0);
});

test('预算类开关不能通过 override 注入（只允许 provider 与 routes）', () => {
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY }, { budgetMaxUnpricedCalls: 5 }),
    /overrides may only contain/
  );
  assert.throws(
    () => loadConfig({ ZHIPU_API_KEY: KEY }, { budgetCny: 5 }),
    /overrides may only contain/
  );
});

test('跨 provider 故障转移：主 provider 429 时切到备用并返回内容', async () => {
  const fetchImpl = fakeFetch((callNo, url) => {
    if (String(url).includes('bigmodel.cn')) return jsonResponse({ error: { message: 'rate limited' } }, 429);
    return jsonResponse(chatPayload({ model: 'Qwen3.8-Flash-Next' }));
  });
  const { client } = makeClient({
    LLM_FALLBACK_PROVIDER: 'amd',
    LLM_FALLBACK_MODEL: 'Qwen3.8-Flash-Next',
    LLM_API_KEY_AMD: 'amd-test-key',
  }, { fetchImpl });
  const result = await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.content, 'hello');
  assert.equal(result.provider, 'amd');
  assert.ok(fetchImpl.calls.some(c => String(c.url).includes('developer.amd.com.cn')), '应请求了备用端点');
});

test('故障转移链：按 LLM_FALLBACK_CHAIN 顺序尝试，第一个 key 额度耗尽时切到第二个 key', async () => {
  const fetchImpl = fakeFetch((callNo, url, options) => {
    if (String(url).includes('bigmodel.cn')) return jsonResponse({ error: { message: 'rate limited' } }, 429);
    const headers = options.headers || {};
    const auth = String(headers.Authorization || headers.authorization || '');
    if (auth.includes('key1')) return jsonResponse({ error: { message: 'quota exhausted' } }, 429);
    return jsonResponse(chatPayload({ model: 'minimax-m2.7' }));
  });
  const { client, config } = makeClient({
    LLM_FALLBACK_CHAIN: 'tokenhub:hy-role,tokenhub2:minimax-m2.7,amd:Qwen3.8-Flash-Next',
    LLM_API_KEY_TOKENHUB: 'key1-abc',
    LLM_API_KEY_TOKENHUB2: 'key2-def',
    LLM_API_KEY_AMD: 'amd-test-key',
  }, { fetchImpl });
  assert.equal(config.fallbacks.length, 3);
  const result = await client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.provider, 'tokenhub2');
  assert.equal(result.model, 'minimax-m2.7');
  assert.ok(fetchImpl.calls.some(c => c.url.includes('tencentmaas')), '应请求 TokenHub 端点');
});

test('未配置备用时不启用故障转移，主 provider 失败直接抛错', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ error: { message: 'rate limited' } }, 429));
  const { client } = makeClient({}, { fetchImpl });
  await assert.rejects(
    () => client.chat({ purpose: 'dialogue', messages: [{ role: 'user', content: 'hi' }] }),
    err => err.kind === 'rate_limited'
  );
});
