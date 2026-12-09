'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createWorker, createRpcClient, loadWorkerEnv } = require('./resume-paused-matches.cjs');

const ROOT = path.join(__dirname, '..', '..');
const ENV = { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'svc-test' };
const MATCH_ID = '628f838a-f669-49d6-a926-4055faf76321';
const LOCK = '11111111-2222-3333-4444-555555555555';

function fakeFetch(rpcImpl) {
  const calls = [];
  async function fetchImpl(url, init) {
    const name = String(url).match(/\/rpc\/([^?]+)$/)[1];
    const body = JSON.parse(init.body);
    calls.push({ name, body });
    const data = rpcImpl(name, body, calls.length);
    return {
      ok: true,
      async json() {
        return data === undefined ? true : data;
      }
    };
  }
  return { fetchImpl, calls };
}

function fakeRuntime(handlers = {}) {
  return {
    async refreshConfig() {},
    engines: {
      matching: {
        async resumePaused(opts) {
          if (handlers.resume) return handlers.resume(opts);
          return { status: 'published', matchId: opts.matchId };
        }
      }
    }
  };
}

test('runOnce：领取任务 → 续跑引擎 → finish 确认，携带 lock_token 且不触发 retry', async () => {
  const { fetchImpl, calls } = fakeFetch(name =>
    name === 'p4_claim_resume_job' ? [{ match_id: MATCH_ID, lock_token: LOCK, attempts: 1 }] : undefined
  );
  const worker = createWorker({ env: ENV, fetchImpl, createRuntimeImpl: () => fakeRuntime() });
  assert.equal(await worker.runOnce(), true);
  assert.deepEqual(calls.map(c => c.name), ['p4_claim_resume_job', 'p4_finish_resume_job']);
  assert.deepEqual(calls[1].body, { p_match_id: MATCH_ID, p_lock_token: LOCK });
});

test('runOnce：引擎抛错 → 不 finish，改走 p4_retry_resume_job 且错误码在白名单内', async () => {
  const { fetchImpl, calls } = fakeFetch(name =>
    name === 'p4_claim_resume_job' ? [{ match_id: MATCH_ID, lock_token: LOCK, attempts: 2 }] : undefined
  );
  const resumeError = new Error('boom');
  resumeError.code = 'ENGINE_ERROR';
  const worker = createWorker({
    env: ENV,
    fetchImpl,
    createRuntimeImpl: () => fakeRuntime({
      resume: async () => { throw resumeError; }
    })
  });
  assert.equal(await worker.runOnce(), true);
  assert.deepEqual(calls.map(c => c.name), ['p4_claim_resume_job', 'p4_retry_resume_job']);
  assert.equal(calls[1].body.p_error_code, 'ENGINE_ERROR');
  assert.equal(calls[1].body.p_lock_token, LOCK);
});

test('runOnce：result.status=failed 视为失败，进入 retry 而不是 finish', async () => {
  const { fetchImpl, calls } = fakeFetch(name =>
    name === 'p4_claim_resume_job' ? [{ match_id: MATCH_ID, lock_token: LOCK, attempts: 1 }] : undefined
  );
  const worker = createWorker({
    env: ENV,
    fetchImpl,
    createRuntimeImpl: () => fakeRuntime({ resume: async () => ({ status: 'failed' }) })
  });
  await worker.runOnce();
  assert.deepEqual(calls.map(c => c.name), ['p4_claim_resume_job', 'p4_retry_resume_job']);
});

test('runOnce：claim 为空 → 无任务，不发任何后续 RPC', async () => {
  const { fetchImpl, calls } = fakeFetch(name => (name === 'p4_claim_resume_job' ? [] : undefined));
  const worker = createWorker({ env: ENV, fetchImpl, createRuntimeImpl: () => fakeRuntime() });
  assert.equal(await worker.runOnce(), false);
  assert.deepEqual(calls.map(c => c.name), ['p4_claim_resume_job']);
});

test('runOnce：claim 响应缺字段 → INVALID_RESPONSE，且不 finish', async () => {
  const { fetchImpl, calls } = fakeFetch(name =>
    name === 'p4_claim_resume_job' ? [{ match_id: MATCH_ID }] : undefined
  );
  const worker = createWorker({ env: ENV, fetchImpl, createRuntimeImpl: () => fakeRuntime() });
  await assert.rejects(() => worker.runOnce(), /INVALID_RESPONSE/);
  assert.deepEqual(calls.map(c => c.name), ['p4_claim_resume_job']);
});

test('createRpcClient：拒绝非 HTTPS 的远程地址与带路径的 URL', () => {
  assert.throws(
    () => createRpcClient({ env: { SUPABASE_URL: 'http://db.example.com', SUPABASE_SERVICE_ROLE_KEY: 'k' }, fetchImpl: async () => {} }),
    /VALIDATION_ERROR/
  );
  assert.throws(
    () => createRpcClient({ env: { SUPABASE_URL: 'https://db.example.com/x', SUPABASE_SERVICE_ROLE_KEY: 'k' }, fetchImpl: async () => {} }),
    /VALIDATION_ERROR/
  );
});

test('worker 从仓库根 .env 找配置文件（文件不存在也不崩）', () => {
  const env = loadWorkerEnv({ SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'k' }, path.join(ROOT, '.env.missing-for-test'));
  assert.equal(env.SUPABASE_URL, 'http://127.0.0.1:1');
});
