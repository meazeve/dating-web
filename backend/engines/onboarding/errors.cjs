'use strict';

const constants = require('../../core/constants.cjs');

/**
 * onboarding 引擎错误。code 一律取 backend/core/constants.cjs 的 API_ERRORS，
 * HTTP 映射由 API 层查表，不在引擎里发明新错误码。
 */
class OnboardingError extends Error {
  /**
   * @param {string} code API_ERRORS 的 key
   * @param {string} message 可读中文；不得包含字段原值
   * @param {object} [details] 只放字段名/计数，不放 birth_date/gender 原值
   */
  constructor(code, message, details) {
    super(message || code);
    this.name = 'OnboardingError';
    this.code = constants.API_ERRORS[code] ? code : 'INTERNAL';
    this.http = (constants.API_ERRORS[this.code] || constants.API_ERRORS.INTERNAL).http;
    this.details = details && typeof details === 'object' ? details : undefined;
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

function isOnboardingError(error) {
  return error instanceof OnboardingError;
}

/** 仓储/LLM 抛出的错误统一转成 OnboardingError，保留 code；未知错误转 INTERNAL。 */
function wrapError(error, fallbackCode) {
  if (isOnboardingError(error)) return error;
  const code = error && typeof error.code === 'string' && constants.API_ERRORS[error.code]
    ? error.code
    : (fallbackCode || 'INTERNAL');
  const wrapped = new OnboardingError(code, (error && error.message) || 'onboarding 引擎调用失败');
  wrapped.cause = error;
  return wrapped;
}

module.exports = Object.freeze({ OnboardingError, isOnboardingError, wrapError });
