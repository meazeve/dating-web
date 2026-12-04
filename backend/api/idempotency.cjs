'use strict';

/**
 * 幂等键（Lane D）
 * 契约：MVP_CONTRACT.md §8.2
 * - 支持 Idempotency-Key（UUID）的写接口：onboarding messages、confirm、decision、
 *   proposals、feedback、reports、blocks、checkins、consents、DELETE /api/me。
 * - 同 key + 同 user + 同 method + 同 path + 同 body hash：重放第一次响应。
 * - 同 key 但 body 不同：409 IDEMPOTENCY_CONFLICT。
 * 优先使用仓储的 mvp_idempotency；仓储未提供时退化为进程内 Map（单进程 MVP）。
 */

const crypto = require('node:crypto');
const { ApiError } = require('./errors.cjs');

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function bucketKey({ scope, key, userId }) {
  return (scope || 'api') + ':' + key + ':' + userId;
}

function createIdempotencyStore(opts) {
  const options = opts || {};
  const repos = options.repos || null;
  const clock = options.clock || (() => new Date());
  const ttlMs = (Number.isFinite(options.ttlHours) ? options.ttlHours : 24) * 60 * 60 * 1000;
  const memory = new Map();

  const repoApi = repos && repos.idempotency && typeof repos.idempotency.get === 'function'
    ? repos.idempotency
    : null;

  async function get(entry) {
    if (repoApi) {
      const row = await repoApi.get({ scope: entry.scope || 'api', key: entry.key, userId: entry.userId });
      if (!row) return null;
      if (row.expiresAt && new Date(row.expiresAt).getTime() <= clock().getTime()) return null;
      return normalizeRow(row);
    }
    const hit = memory.get(bucketKey(entry));
    if (!hit) return null;
    if (hit.expiresAt <= clock().getTime()) {
      memory.delete(bucketKey(entry));
      return null;
    }
    return hit;
  }

  async function put(entry) {
    const expiresAt = new Date(clock().getTime() + ttlMs);
    if (repoApi) {
      await repoApi.put({
        scope: entry.scope || 'api',
        key: entry.key,
        userId: entry.userId,
        method: entry.method,
        path: entry.path,
        requestHash: entry.requestHash,
        response: entry.response,
        status: entry.status || 200,
        expiresAt
      });
      return;
    }
    memory.set(bucketKey(entry), {
      requestHash: entry.requestHash,
      response: entry.response,
      status: entry.status || 200,
      expiresAt: expiresAt.getTime()
    });
  }

  async function purgeExpired() {
    if (repoApi && typeof repoApi.purgeExpired === 'function') {
      await repoApi.purgeExpired(clock());
      return;
    }
    const now = clock().getTime();
    for (const [key, entry] of memory) {
      if (entry.expiresAt <= now) memory.delete(key);
    }
  }

  return { get, put, purgeExpired };
}

function normalizeRow(row) {
  let response = row.response;
  if (typeof response === 'string') {
    try {
      response = JSON.parse(response);
    } catch {
      response = null;
    }
  }
  if (response === undefined) response = row.responseJson;
  return { requestHash: row.requestHash || row.request_hash, response, status: row.status || 200 };
}

/**
 * 请求体哈希：method + path + 原始 JSON 文本。
 */
function requestFingerprint({ method, path, rawBody }) {
  return sha256(String(method) + '\n' + String(path) + '\n' + (rawBody || ''));
}

function assertIdempotencyKey(headerValue) {
  if (typeof headerValue !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(headerValue)) {
    throw new ApiError('VALIDATION_ERROR', 'Idempotency-Key 必须是 UUID', { field: 'Idempotency-Key' });
  }
  return headerValue.toLowerCase();
}

module.exports = {
  createIdempotencyStore,
  requestFingerprint,
  assertIdempotencyKey,
  sha256
};
