#!/usr/bin/env node
/**
 * =============================================================================
 *  scripts/selftest.mjs —— 模型服务配置层离线自测（零依赖、不发真实请求）
 * =============================================================================
 *
 *  用法：node scripts/selftest.mjs      退出码 0 = 全绿
 *
 *  覆盖：
 *   A. config      默认值、resolveModel、环境变量覆盖、维度边界
 *   B. env         isPlaceholder 各类占位值、redact 前4后4、redactText、DATABASE_URL 剥密码
 *   C. zhipu       假 fetch：正常 chat/embed、429+Retry-After 重试、5xx 退避耗尽、
 *                  401 不重试、超时（真实 AbortSignal.timeout）、错误脱敏、网络错误重试
 *   D. cost        价格表未知单价返回 cny:null、embedding 计费、JSONL 写入与聚合
 *   E. doctor      runDoctor 无 key 时结构完整、有假 key 时占位识别为 FAIL
 *
 *  安全断言：所有错误对象 JSON.stringify 后不得包含完整假 key。
 * =============================================================================
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 伪造一个形如智谱的 key（非真实值），用于脱敏断言
const FAKE_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.FAKEKEYFORSELFTEST1234';
process.env.ZHIPU_API_KEY = FAKE_KEY;
process.env.MODEL_BUDGET_ENFORCED = 'false';

const { modelsConfig, resolveModel, resolveEmbedding, REQUIRED_PURPOSES } = await import('../config/models.config.mjs');
const { isPlaceholder, redact, redactText, redactDatabaseUrl, readEnv } = await import('../lib/env.mjs');
const { createZhipuClient, ZhipuError } = await import('../lib/zhipu.mjs');
const { recordUsage, summarizeUsage, calcCost, getPrice, hashPii } = await import('../lib/cost.mjs');
const { runDoctor } = await import('./doctor.mjs');

let passed = 0;
let failed = 0;
const failures = [];

/** 极简断言包装，输出统一 */
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push({ name, message: error?.message ?? String(error) });
    console.log(`  ✗ ${name}`);
    console.log(`      ${String(error?.message ?? error).split('\n').join('\n      ')}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

/** 断言字符串里不含完整 key */
function assertNoLeak(text, key = FAKE_KEY) {
  assert.ok(!String(text).includes(key), `发现密钥泄露：${redact(String(text))}`);
}

/** 构造假 Response */
function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** 可编排的假 fetch：按顺序返回预设响应或抛错 */
function scriptedFetch(steps) {
  const calls = [];
  const impl = async (url, init) => {
    const index = calls.length;
    calls.push({ url, init });
    const step = steps[Math.min(index, steps.length - 1)];
    return typeof step === 'function' ? step(url, init) : step;
  };
  return { impl, calls };
}

const noSleep = async () => {};

// ═════════════════════════════════════════════════════════════════════════════
section('A. config —— 模型配置');
// ═════════════════════════════════════════════════════════════════════════════

await test('baseUrl 为智谱 OpenAI 兼容地址', () => {
  assert.equal(modelsConfig.baseUrl, 'https://open.bigmodel.cn/api/paas/v4');
});

await test('三档默认模型映射正确', () => {
  assert.equal(modelsConfig.chat.tier.fast, 'glm-5.3-flash');
  assert.equal(modelsConfig.chat.tier.balanced, 'glm-5.4');
  assert.equal(modelsConfig.chat.tier.strong, 'glm-5.4');
});

await test('必需用途齐全，dialogue_agent 单轮超时 8000ms', () => {
  for (const purpose of REQUIRED_PURPOSES) assert.ok(modelsConfig.purposes[purpose], `缺少用途 ${purpose}`);
  assert.equal(resolveModel('dialogue_agent').timeoutMs, 8000);
  assert.ok(resolveModel('onboarding_extract').timeoutMs > 8000, '抽取超时应放宽');
});

await test('resolveModel 返回结构完整', () => {
  const resolved = resolveModel('dialogue_agent');
  for (const field of ['model', 'temperature', 'maxTokens', 'timeoutMs', 'tier']) {
    assert.ok(field in resolved, `缺少字段 ${field}`);
  }
  assert.equal(resolved.model, 'glm-5.3-flash');
  assert.equal(resolved.tier, 'fast');
});

await test('resolveModel 未知用途抛错', () => {
  assert.throws(() => resolveModel('no_such_purpose'), /未知用途/);
});

await test('embedding 默认 embedding-3 / 1024 / normalize=true', () => {
  const embedding = resolveEmbedding();
  assert.equal(embedding.model, 'embedding-3');
  assert.equal(embedding.dimensions, 1024);
  assert.equal(embedding.normalize, true);
});

await test('retry 默认 3 次 / 500ms / ×2', () => {
  assert.equal(modelsConfig.retry.max_attempts, 3);
  assert.equal(modelsConfig.retry.base_delay_ms, 500);
  assert.equal(modelsConfig.retry.backoff, 2);
  assert.deepEqual(modelsConfig.retry.retryOn, [429, 500, 502, 503, 504]);
});

await test('guardrails 预算不封顶 + 计量开启 + PII 哈希', () => {
  assert.equal(modelsConfig.guardrails.budget_enforced, false);
  assert.equal(modelsConfig.guardrails.budget_per_pair_tokens, null);
  assert.equal(modelsConfig.guardrails.budget_per_user_daily_cny, null);
  assert.equal(modelsConfig.guardrails.logging.record_usage, true);
  assert.equal(modelsConfig.guardrails.logging.pii_mode, 'hash');
});

await test('localModel 预留段默认值正确', () => {
  assert.equal(modelsConfig.localModel.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(modelsConfig.localModel.model, '');
  assert.equal(modelsConfig.localModel.enabled, false);
});

// ═════════════════════════════════════════════════════════════════════════════
section('B. env —— 占位识别 / 脱敏');
// ═════════════════════════════════════════════════════════════════════════════

await test('isPlaceholder 识别常见占位值', () => {
  const placeholders = [
    'sk-xxxx',
    'sk-xxxxxxxxxxxxxxxxxxxx',
    'your-api-key',
    'YOUR_KEY_HERE',
    '<your-key>',
    '<ZHIPU_API_KEY>',
    'CHANGE_ME',
    'change-me-please',
    'test-placeholder',
    'REPLACE_ME',
    'PLACEHOLDER',
    'dummykey',
    'sk-1234567890123456789012345678901x',
    'xxxxxxxx',
    '',
  ];
  for (const value of placeholders) {
    assert.equal(isPlaceholder(value), true, `应识别为占位：${value}`);
  }
});

await test('isPlaceholder 不误杀真实形态 key', () => {
  assert.equal(isPlaceholder(FAKE_KEY), false);
});

await test('redact 只保留前 4 后 4', () => {
  const output = redact(FAKE_KEY);
  assert.equal(output, `${FAKE_KEY.slice(0, 4)}***${FAKE_KEY.slice(-4)}`);
  assertNoLeak(output);
  assert.equal(redact(FAKE_KEY).length, 4 + 3 + 4);
});

await test('redact 短密钥一律 ***（避免拼出完整值）', () => {
  assert.equal(redact('abcdefgh'), '***');
  assert.equal(redact('1234'), '***');
  assert.equal(redact(''), '(unset)');
  assert.equal(redact(undefined), '(unset)');
});

await test('redactText 从混合文本里抹掉密钥', () => {
  const text = `Authorization: Bearer ${FAKE_KEY} failed; raw=${FAKE_KEY}`;
  const output = redactText(text);
  assertNoLeak(output);
  assert.ok(output.includes('Bearer a1b2***1234'));
});

await test('redactDatabaseUrl 剥掉密码', () => {
  const output = redactDatabaseUrl('postgres://postgres:supersecret@localhost:5432/postgres');
  assert.ok(!output.includes('supersecret'), output);
  assert.ok(output.includes('localhost:5432'));
});

await test('readEnv 返回结构正常且敏感值已脱敏', () => {
  const env = readEnv();
  assert.equal(typeof env.ok, 'boolean');
  assert.ok(Array.isArray(env.missing));
  assert.equal(env.apiKey, FAKE_KEY);
  assertNoLeak(JSON.stringify({ ...env, apiKey: null }));
});

// ═════════════════════════════════════════════════════════════════════════════
section('C. zhipu —— 假 fetch 驱动的客户端');
// ═════════════════════════════════════════════════════════════════════════════

await test('chat 成功：URL / 鉴权头 / 请求体 / usage 归一化', async () => {
  const { impl, calls } = scriptedFetch([
    () =>
      jsonResponse(200, {
        choices: [{ message: { content: 'hi' } }],
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
      }),
  ]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep });
  const result = await client.chat({
    model: 'glm-5.4',
    messages: [{ role: 'user', content: '你好' }],
    temperature: 0.7,
    maxTokens: 16,
    responseFormat: 'json',
    timeoutMs: 8000,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.usage, { promptTokens: 12, completionTokens: 3, totalTokens: 15 });
  assert.equal(typeof result.latencyMs, 'number');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'glm-5.4');
  assert.equal(body.max_tokens, 16);
  assert.equal(body.temperature, 0.7);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.ok(calls[0].init.signal, '应带 AbortSignal');
});

await test('embed 成功：走 /embeddings，带 dimensions', async () => {
  const { impl, calls } = scriptedFetch([
    () => jsonResponse(200, { data: [{ embedding: [0.1, 0.2, 0.3] }], usage: { total_tokens: 5 } }),
  ]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep });
  const result = await client.embed({ input: '爱徒步的猫', dimensions: 1024 });
  assert.equal(result.ok, true);
  assert.equal(result.data.vectors[0].length, 3);
  assert.equal(calls[0].url, 'https://open.bigmodel.cn/api/paas/v4/embeddings');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.dimensions, 1024);
  assert.equal(body.model, 'embedding-3');
});

await test('embed 拒绝越界维度（不发出请求）', async () => {
  const { impl, calls } = scriptedFetch([() => jsonResponse(200, { data: [] })]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep });
  await assert.rejects(() => client.embed({ input: 'x', dimensions: 4096 }), /256–2048/);
  await assert.rejects(() => client.embed({ input: 'x', dimensions: 64 }), /256–2048/);
  assert.equal(calls.length, 0);
});

await test('429 + Retry-After 后重试成功，且按 Retry-After 等待', async () => {
  const waits = [];
  const { impl, calls } = scriptedFetch([
    () =>
      jsonResponse(
        429,
        { error: { code: '1302', message: '并发过高，请稍后再试' } },
        { 'retry-after': '1' },
      ),
    () => jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 2 } }),
  ]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: async (ms) => waits.push(ms) });
  const result = await client.chat({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [1000], '应按 Retry-After=1s 等待');
});

await test('429 无 Retry-After 时走指数退避 500ms → 1000ms', async () => {
  const waits = [];
  const { impl } = scriptedFetch([
    () => jsonResponse(429, { error: { code: '1302', message: 'rate limited' } }),
    () => jsonResponse(503, { error: { code: '500', message: 'busy' } }),
    () => jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }),
  ]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: async (ms) => waits.push(ms) });
  const result = await client.chat({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.attempts, 3);
  assert.deepEqual(waits, [500, 1000]);
});

await test('5xx 重试耗尽后抛 ZhipuError（status/code 保留、可重试标记）', async () => {
  const { impl, calls } = scriptedFetch([
    () => jsonResponse(500, { error: { code: '1234', message: '内部错误' } }),
  ]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep });
  await assert.rejects(
    () => client.chat({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }] }),
    (error) => {
      assert.ok(error instanceof ZhipuError);
      assert.equal(error.status, 500);
      assert.equal(error.code, '1234');
      assert.equal(error.retryable, true);
      assert.ok(error.message.includes('内部错误'));
      assertNoLeak(JSON.stringify(error.toJSON()));
      return true;
    },
  );
  assert.equal(calls.length, 3, 'max_attempts=3 应共请求 3 次');
});

await test('401 不重试（只请求 1 次）', async () => {
  const { impl, calls } = scriptedFetch([
    () => jsonResponse(401, { error: { code: '1000', message: 'Authentication Failed' } }),
  ]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep });
  await assert.rejects(
    () => client.chat({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }] }),
    (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.retryable, false);
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

await test('超时：AbortSignal.timeout 生效，抛 code=TIMEOUT', async () => {
  // 假 fetch 用 Node 内置定时器模拟「永挂起、直到 signal 触发」的真实网络请求。
  // 不用 promise 内 addEventListener('abort')：AbortSignal.timeout 的事件监听器
  // 会持有 promise，使进程无法退出（unsettled top-level await）。
  const hangingFetch = (url, init) =>
    new Promise((resolve, reject) => {
      const signal = init?.signal;
      const timer = setInterval(() => {
        if (signal?.aborted) {
          clearInterval(timer);
          reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        }
      }, 10);
    });
  const client = createZhipuClient({
    apiKey: FAKE_KEY,
    fetchImpl: hangingFetch,
    sleepImpl: noSleep,
    retry: { max_attempts: 2, base_delay_ms: 1, backoff: 2 },
  });
  const startedAt = Date.now();
  await assert.rejects(
    () => client.chat({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }], timeoutMs: 120 }),
    (error) => {
      assert.equal(error.code, 'TIMEOUT');
      assert.equal(error.retryable, true);
      assert.match(error.message, /请求超时/);
      assertNoLeak(JSON.stringify(error.toJSON()));
      return true;
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 100 && elapsed < 3000, `超时应在 ~120ms 附近触发，实际 ${elapsed}ms`);
});

await test('网络错误会重试，最终成功', async () => {
  let count = 0;
  const flakyFetch = async () => {
    count += 1;
    if (count === 1) throw new TypeError('fetch failed');
    return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
  };
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: flakyFetch, sleepImpl: noSleep });
  const result = await client.chat({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
});

await test('错误脱敏：智谱错误体回显 key 也不会泄露', async () => {
  const { impl } = scriptedFetch([
    () =>
      jsonResponse(400, {
        error: { code: '1210', message: `Invalid key: ${FAKE_KEY} (Bearer ${FAKE_KEY})` },
      }),
  ]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep });
  await assert.rejects(
    () => client.chat({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }] }),
    (error) => {
      assertNoLeak(error.message);
      assertNoLeak(JSON.stringify(error.toJSON()));
      return true;
    },
  );
});

await test('非 JSON 响应体（网关错误页）不崩溃且脱敏', async () => {
  const { impl } = scriptedFetch([
    () => new Response(`<html>Bad Gateway ${FAKE_KEY}</html>`, { status: 502 }),
  ]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep, retry: { max_attempts: 1 } });
  await assert.rejects(
    () => client.chat({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }] }),
    (error) => {
      assert.equal(error.status, 502);
      assertNoLeak(JSON.stringify(error.toJSON()));
      return true;
    },
  );
});

await test('health() 成功路径', async () => {
  const { impl, calls } = scriptedFetch([() => jsonResponse(200, { choices: [{ message: { content: '' } }] })]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep });
  const health = await client.health();
  assert.equal(health.ok, true);
  assert.ok(health.message.includes('a1b2***1234'));
  assertNoLeak(health.message);
  assert.equal(JSON.parse(calls[0].init.body).max_tokens, 1);
});

await test('health() 鉴权失败路径：不抛错、脱敏', async () => {
  const { impl } = scriptedFetch([() => jsonResponse(401, { error: { code: '1000', message: 'Authentication Failed' } })]);
  const client = createZhipuClient({ apiKey: FAKE_KEY, fetchImpl: impl, sleepImpl: noSleep });
  const health = await client.health();
  assert.equal(health.ok, false);
  assert.equal(health.status, 401);
  assertNoLeak(health.message);
});

await test('空 key 时 health() 直接失败且不发请求', async () => {
  const { impl, calls } = scriptedFetch([() => jsonResponse(200, {})]);
  const client = createZhipuClient({ apiKey: '', fetchImpl: impl, sleepImpl: noSleep });
  const health = await client.health();
  assert.equal(health.ok, false);
  assert.equal(calls.length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
section('D. cost —— 计量');
// ═════════════════════════════════════════════════════════════════════════════

await test('未知单价返回 cny=null + note', () => {
  const result = calcCost({ model: 'glm-5.4', promptTokens: 1000, completionTokens: 500 });
  assert.equal(result.cny, null);
  assert.match(result.note, /核对/);
  assert.equal(getPrice('glm-5.4').known, false);
});

await test('embedding-3 计费：0.5 元/百万 tokens', () => {
  const result = calcCost({ model: 'embedding-3', promptTokens: 1_000_000, completionTokens: 0 });
  assert.equal(result.cny, 0.5);
  const small = calcCost({ model: 'embedding-3', promptTokens: 2000, completionTokens: 0 });
  assert.equal(small.cny, 0.001);
});

await test('未收录模型按未知处理', () => {
  assert.equal(calcCost({ model: 'some-unknown', promptTokens: 10 }).cny, null);
});

await test('hashPii 只输出哈希', () => {
  const hashed = hashPii('user-uuid-1234');
  assert.equal(typeof hashed, 'string');
  assert.equal(hashed.length, 16);
  assert.ok(!hashed.includes('user-uuid-1234'));
});

await test('recordUsage 写 JSONL 且 summarizeUsage 能聚合', async () => {
  const record = await recordUsage({
    purpose: 'dialogue_agent',
    model: 'glm-5.3-flash',
    usage: { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 },
    latencyMs: 1200,
    attempts: 1,
    pairId: 'pair-1',
    userId: 'user-1',
  });
  assert.equal(record.promptTokens, 800);
  assert.equal(record.completionTokens, 200);
  assert.equal(record.totalTokens, 1000);
  assert.equal(record.cny, null);
  assert.equal(record.persisted, true);
  assert.ok(fs.existsSync(record.file), 'JSONL 文件应存在');

  await recordUsage({
    purpose: 'profile_embedding',
    model: 'embedding-3',
    usage: { prompt_tokens: 1000, completion_tokens: 0 },
  });
  await recordUsage({
    purpose: 'moderation_text',
    model: 'glm-5.4',
    usage: null,
    ok: false,
  });

  const summary = summarizeUsage();
  assert.ok(summary.calls >= 3);
  assert.ok(summary.totals.totalTokens >= 2000);
  assert.ok(summary.byModel['embedding-3'].cny > 0);
  assert.ok(summary.byModel['glm-5.3-flash'].cnyUnknownCalls >= 1);
  assert.ok(summary.byPurpose['moderation_text'].calls >= 1);
  assert.ok(summary.unpriced.includes('glm-5.3-flash'));
  assert.ok(summary.failures >= 1);
  assertNoLeak(JSON.stringify(summary));

  // 上次的计量文件内容不含 PII 原文
  const content = fs.readFileSync(record.file, 'utf8');
  assert.ok(!content.includes('pair-1'));
  assert.ok(!content.includes('user-1'));
});

// ═════════════════════════════════════════════════════════════════════════════
section('E. doctor —— 结果结构');
// ═════════════════════════════════════════════════════════════════════════════

await test('有（假）key 时 runDoctor 结构完整、无 FAIL、无泄露', async () => {
  const originalLog = console.log;
  console.log = () => {};
  let report;
  try {
    report = await runDoctor({ live: false });
  } finally {
    console.log = originalLog;
  }
  assert.equal(report.check, 'doctor');
  assert.ok(Array.isArray(report.results) && report.results.length >= 8);
  assert.equal(report.exitCode, 0);
  // 有 key 时不应有 env-file FAIL
  const envFile = report.results.find((item) => item.id === 'env-file');
  assert.equal(envFile.status, 'PASS');
  assertNoLeak(JSON.stringify(report.results));
});

await test('无 key 时 runDoctor 报 FAIL 且退出码 1，输出结构正常', async () => {
  const backup = process.env.ZHIPU_API_KEY;
  delete process.env.ZHIPU_API_KEY;
  const originalLog = console.log;
  console.log = () => {};
  let report;
  try {
    report = await runDoctor({ live: false });
  } finally {
    console.log = originalLog;
    process.env.ZHIPU_API_KEY = backup;
  }
  assert.equal(report.exitCode, 1);
  const envFile = report.results.find((item) => item.id === 'env-file');
  assert.equal(envFile.status, 'FAIL');
  assert.ok(envFile.detail.includes('ZHIPU_API_KEY'));
});

await test('占位 key 时 doctor 的 placeholder 项为 FAIL', async () => {
  const backup = process.env.ZHIPU_API_KEY;
  process.env.ZHIPU_API_KEY = 'test-placeholder';
  const originalLog = console.log;
  console.log = () => {};
  let report;
  try {
    report = await runDoctor({ live: false });
  } finally {
    console.log = originalLog;
    process.env.ZHIPU_API_KEY = backup ?? FAKE_KEY;
  }
  const placeholder = report.results.find((item) => item.id === 'placeholder');
  assert.equal(placeholder.status, 'FAIL');
  assert.equal(report.exitCode, 1);
});

// ═════════════════════════════════════════════════════════════════════════════
section('F. 临时目录隔离（不污染 backend/.usage）');
// ═════════════════════════════════════════════════════════════════════════════

await test('summarizeUsage 对不存在目录返回空汇总', () => {
  const emptyDir = path.join(os.tmpdir(), `dsh-usage-${Date.now()}`);
  const summary = summarizeUsage({ dir: emptyDir });
  assert.equal(summary.calls, 0);
  assert.deepEqual(summary.byModel, {});
});

// ── 汇总 ─────────────────────────────────────────────────────────────────────
console.log(`\n自测结果：${passed} 通过 / ${failed} 失败`);
if (failed > 0) {
  for (const failure of failures) console.log(`  ✗ ${failure.name}\n      ${failure.message}`);
  process.exitCode = 1;
} else {
  console.log('全部通过（离线，无真实网络调用）。');
}
