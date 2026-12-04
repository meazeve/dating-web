'use strict';

/**
 * 统一错误模型（Lane D）
 * 契约：MVP_CONTRACT.md §8.1 / §8.3
 * - 错误码与 HTTP 状态映射只来自 backend/core/constants.cjs（只读）。
 * - 不把 SQL / 堆栈 / token / 密钥 / 聊天原文 / birth_date / gender 放进错误。
 */

const { API_ERRORS, ERROR_HTTP_STATUS } = require('../core/constants.cjs');

class ApiError extends Error {
  constructor(code, message, details) {
    const known = API_ERRORS[code];
    const resolved = known ? code : 'INTERNAL';
    super(message || (known && known.message) || '服务内部错误');
    this.name = 'ApiError';
    this.code = resolved;
    this.status = ERROR_HTTP_STATUS[resolved] || 500;
    this.details = details === undefined ? null : details;
    this.expose = resolved !== 'INTERNAL';
  }
}

function apiError(code, message, details) {
  return new ApiError(code, message, details);
}

/** 把仓库/引擎/未知错误归一化为可安全返回的错误对象。 */
function normalizeError(error) {
  if (error instanceof ApiError) {
    return { code: error.code, status: error.status, message: error.message, details: error.details };
  }
  const code = error && typeof error.code === 'string' ? error.code : null;
  if (code && Object.prototype.hasOwnProperty.call(API_ERRORS, code)) {
    return {
      code,
      status: ERROR_HTTP_STATUS[code],
      message: API_ERRORS[code].message,
      details: sanitizeDetails(error.details)
    };
  }
  return { code: 'INTERNAL', status: 500, message: API_ERRORS.INTERNAL.message, details: null };
}

/** details 只允许字段名/计数等非敏感信息。 */
function sanitizeDetails(details) {
  if (details === undefined || details === null) return null;
  if (typeof details !== 'object' || Array.isArray(details)) return null;
  const out = Object.create(null);
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'string') {
      out[key] = value.length > 200 ? value.slice(0, 200) : value;
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value.filter(item => typeof item === 'string' || typeof item === 'number').slice(0, 50);
    } else {
      out[key] = '[object]';
    }
  }
  return out;
}

module.exports = { ApiError, apiError, normalizeError, sanitizeDetails };
