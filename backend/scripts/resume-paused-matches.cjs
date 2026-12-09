#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { loadEnvFile } = require('../llm/env-file.cjs');
const { createRuntime } = require('../bootstrap/runtime.cjs');

const ROOT = path.join(__dirname, '..', '..');
const CLAIM_LEASE_SECONDS = 1800;
const POLL_INTERVAL_MS = 5000;
const REQUEST_TIMEOUT_MS = 10000;
const KNOWN_ERROR_CODES = new Set([
  'ENGINE_ERROR',
  'HTTP_ERROR',
  'INVALID_RESPONSE',
  'NETWORK_ERROR',
  'NOT_FOUND',
  'NOT_IMPLEMENTED',
  'UPSTREAM_AUTH',
  'UPSTREAM_DB',
  'VALIDATION_ERROR',
  'WORKER_ERROR'
]);

function loadWorkerEnv(processEnv = process.env, envFile = path.join(ROOT, '.env')) {
  return Object.assign({}, loadEnvFile(envFile), processEnv);
}

function safeErrorCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return KNOWN_ERROR_CODES.has(code) || /^HTTP_[1-5][0-9]{2}$/.test(code) ? code : 'WORKER_ERROR';
}

function makeError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function createLogger() {
  return {
    info(event, fields = {}) { console.log('[resume-paused-matches]', event, JSON.stringify(fields)); },
    warn(event, fields = {}) { console.warn('[resume-paused-matches]', event, JSON.stringify(fields)); },
    error(event, fields = {}) { console.error('[resume-paused-matches]', event, JSON.stringify(fields)); }
  };
}

function createRpcClient({ env, fetchImpl = fetch }) {
  const base = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!base || !key) throw makeError('VALIDATION_ERROR');

  let baseUrl;
  try {
    baseUrl = new URL(base);
  } catch {
    throw makeError('VALIDATION_ERROR');
  }
  const hostname = baseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const localHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  if ((!localHost && baseUrl.protocol !== 'https:') || (localHost && !['http:', 'https:'].includes(baseUrl.protocol)) ||
      baseUrl.username || baseUrl.password || baseUrl.pathname !== '/' || baseUrl.search || baseUrl.hash) {
    throw makeError('VALIDATION_ERROR');
  }

  return async function rpc(name, body) {
    let response;
    try {
      response = await fetchImpl(`${base}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch {
      throw makeError('NETWORK_ERROR');
    }
    if (!response.ok) throw makeError(`HTTP_${response.status}`);
    try {
      return await response.json();
    } catch {
      throw makeError('INVALID_RESPONSE');
    }
  };
}

function createWorker({ env, fetchImpl, createRuntimeImpl = createRuntime, logger, clock = () => new Date() }) {
  const rpc = createRpcClient({ env, fetchImpl });
  const log = logger || { info() {}, warn() {}, error() {} };

  async function runOnce() {
    const rows = await rpc('p4_claim_resume_job', { p_lease_seconds: CLAIM_LEASE_SECONDS });
    const job = Array.isArray(rows) ? rows[0] : null;
    if (!job) return false;
    if (typeof job.match_id !== 'string' || typeof job.lock_token !== 'string') {
      throw makeError('INVALID_RESPONSE');
    }

    const matchId = job.match_id;
    try {
      const runtime = createRuntimeImpl({ driver: 'supabase', env, logger: log, clock });
      await runtime.refreshConfig();
      const result = await runtime.engines.matching.resumePaused({ matchId, requestId: job.lock_token });
      if (result && result.status === 'failed') throw makeError('ENGINE_ERROR');
      const finished = await rpc('p4_finish_resume_job', {
        p_match_id: matchId,
        p_lock_token: job.lock_token
      });
      log.info('job_finished', { matchId, acknowledged: finished === true });
    } catch (error) {
      const code = safeErrorCode(error);
      try {
        const retried = await rpc('p4_retry_resume_job', {
          p_match_id: matchId,
          p_lock_token: job.lock_token,
          p_error_code: code
        });
        log.warn('job_retry_scheduled', { matchId, code, acknowledged: retried === true });
      } catch (retryError) {
        log.error('job_retry_failed', { matchId, code: safeErrorCode(retryError) });
        throw retryError;
      }
    }
    return true;
  }

  async function run({ once = false, signal } = {}) {
    do {
      let found = false;
      try {
        found = await runOnce();
      } catch (error) {
        const code = safeErrorCode(error);
        log.error('worker_poll_failed', { code });
        if (once) throw makeError(code);
      }
      if (once || signal && signal.aborted) return;
      if (!found) await wait(POLL_INTERVAL_MS, signal);
    } while (!signal || !signal.aborted);
  }

  return { runOnce, run };
}

function wait(ms, signal) {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    }
    if (signal) {
      if (signal.aborted) done();
      else signal.addEventListener('abort', done, { once: true });
    }
  });
}

async function main(argv = process.argv.slice(2)) {
  const env = loadWorkerEnv();
  const logger = createLogger();
  const worker = createWorker({ env, logger });
  const once = argv.includes('--once');
  const controller = new AbortController();
  const shutdown = signal => {
    logger.info('stopping', { signal });
    controller.abort();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    if (once) {
      const found = await worker.runOnce();
      logger.info('once_complete', { processed: found });
    } else {
      logger.info('started', { pollIntervalMs: POLL_INTERVAL_MS });
      await worker.run({ signal: controller.signal });
    }
  } finally {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
  }
}

if (require.main === module) {
  main().catch(error => {
    const code = safeErrorCode(error);
    console.error('[resume-paused-matches] stopped', JSON.stringify({ code }));
    process.exitCode = 1;
  });
}

module.exports = { createWorker, createRpcClient, loadWorkerEnv, safeErrorCode };
