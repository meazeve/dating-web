'use strict';

/**
 * HTTP 基础工具（Lane D，零依赖）
 * 契约：MVP_CONTRACT.md §7.5 / §8.1
 */

const crypto = require('node:crypto');
const { ApiError } = require('./errors.cjs');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DEFAULT_CORS_ORIGINS = Object.freeze([
  'http://127.0.0.1:8000',
  'http://localhost:8000',
  'http://127.0.0.1:8787',
  // 本地 H5 / 演示端常用端口（任务要求 5173 / 8801 / 8080 白名单）
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  'http://127.0.0.1:8801',
  'http://localhost:8801',
  'http://127.0.0.1:8080',
  'http://localhost:8080'
]);

const CORS_ALLOW_METHODS = 'GET,POST,PUT,DELETE,OPTIONS';
const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, X-Request-Id, Idempotency-Key, x-dev-user-id, x-dev-role';

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function resolveRequestId(headers) {
  const raw = headers && (headers['x-request-id'] || headers['X-Request-Id']);
  return isUuid(raw) ? raw.toLowerCase() : crypto.randomUUID();
}

function parseCorsOrigins(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_CORS_ORIGINS.slice();
  return raw
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
}

function isOriginAllowed(origin, allowed) {
  if (!origin) return true;
  return allowed.includes(origin);
}

/**
 * 应用 CORS 响应头；不在白名单时返回 false（调用方回 403）。
 * 不使用 `*` 与 credentials 的组合。
 */
function applyCorsHeaders(req, res, allowedOrigins) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  if (!isOriginAllowed(origin, allowedOrigins)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
  res.setHeader('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
  res.setHeader('Access-Control-Max-Age', '600');
  return true;
}

/**
 * 读取请求体，超过上限抛 413。
 * @returns {Promise<string>}
 */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      // 不消费 body，直接拒绝；连接由 server 关闭
      resolve({ tooLarge: true, raw: '' });
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    function fail() {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      resolve({ tooLarge: true, raw: '' });
    }
    function onData(chunk) {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail();
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      if (settled) return;
      settled = true;
      resolve({ tooLarge: false, raw: Buffer.concat(chunks).toString('utf8') });
    }
    function onError(error) {
      if (settled) return;
      settled = true;
      reject(error);
    }
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function isJsonContentType(header) {
  if (typeof header !== 'string' || header.trim() === '') return false;
  return /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i.test(header.trim());
}

/** 写操作必须 JSON（缺失 Content-Type 且无 body 时按 {} 处理）。 */
function parseJsonBody(raw, { requireJson, contentType }) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed === '') return {};
  if (requireJson && !isJsonContentType(contentType)) {
    throw new ApiError('VALIDATION_ERROR', '请求体必须是 application/json', { field: 'content-type' });
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    return parsed;
  } catch {
    throw new ApiError('VALIDATION_ERROR', '请求体不是合法 JSON 对象');
  }
}

function sendJson(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (value !== undefined && value !== null) res.setHeader(key, value);
    }
  }
  res.end(body);
}

function sendSuccess(res, requestId, data, status, extraHeaders) {
  sendJson(res, status || 200, {
    ok: true,
    data: data === undefined ? null : data,
    error: null,
    requestId
  }, extraHeaders);
}

function sendFailure(res, requestId, error, extraHeaders) {
  const status = error.status || 500;
  sendJson(res, status, {
    ok: false,
    data: null,
    error: {
      code: error.code || 'INTERNAL',
      message: error.message || '服务内部错误',
      details: error.details === undefined ? null : error.details
    },
    requestId
  }, extraHeaders);
}

module.exports = {
  DEFAULT_CORS_ORIGINS,
  CORS_ALLOW_METHODS,
  CORS_ALLOW_HEADERS,
  isUuid,
  resolveRequestId,
  parseCorsOrigins,
  applyCorsHeaders,
  readBody,
  isJsonContentType,
  parseJsonBody,
  sendJson,
  sendSuccess,
  sendFailure
};
