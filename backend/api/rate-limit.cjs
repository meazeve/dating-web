'use strict';

/**
 * 内存限流（Lane D）
 * 契约：MVP_CONTRACT.md §8.4
 * 单进程 MVP 足够；滑动窗口（每个 key 保存窗口内的时间戳）。
 */

function createRateLimiter(opts) {
  const options = opts || {};
  const clock = options.clock || (() => new Date());
  const buckets = new Map();

  function keyFor(name, id) {
    return name + ':' + id;
  }

  /**
   * @param {string} name 桶名
   * @param {string} id 用户/IP
   * @param {{limit:number, windowMs:number}} rule
   * @returns {{allowed:boolean, retryAfterMs:number}}
   */
  function hit(name, id, rule) {
    const now = clock().getTime();
    const key = keyFor(name, id);
    let stamps = buckets.get(key);
    if (!stamps) {
      stamps = [];
      buckets.set(key, stamps);
    }
    const cutoff = now - rule.windowMs;
    while (stamps.length > 0 && stamps[0] <= cutoff) stamps.shift();
    if (stamps.length >= rule.limit) {
      const retryAfterMs = Math.max(0, stamps[0] + rule.windowMs - now);
      return { allowed: false, retryAfterMs };
    }
    stamps.push(now);
    return { allowed: true, retryAfterMs: 0 };
  }

  function reset() {
    buckets.clear();
  }

  function purge() {
    const now = clock().getTime();
    for (const [key, stamps] of buckets) {
      if (stamps.length === 0 || stamps[stamps.length - 1] <= now - 24 * 3600_000) {
        buckets.delete(key);
      }
    }
  }

  return { hit, reset, purge };
}

const RATE_RULES = Object.freeze({
  ONBOARDING_MESSAGE: Object.freeze({ limit: 20, windowMs: 60_000 }),
  USER_WRITE: Object.freeze({ limit: 60, windowMs: 60_000 }),
  AUTH_FAILURE_IP: Object.freeze({ limit: 30, windowMs: 5 * 60_000 }),
  AUTH_CONFIRM: Object.freeze({ limit: 10, windowMs: 60_000 }),
  INCIDENT_REPORT: Object.freeze({ limit: 12, windowMs: 60 * 60_000 }),
  INCIDENT_REPORT_GLOBAL: Object.freeze({ limit: 120, windowMs: 60 * 60_000 }),
  MATCHING_RUN: Object.freeze({ limit: 5, windowMs: 60 * 60_000 })
});

function readIncidentReportGlobalRule(env, override) {
  const rule = Object.assign({}, RATE_RULES.INCIDENT_REPORT_GLOBAL);
  for (const [field, name] of [
    ['limit', 'INCIDENT_REPORT_GLOBAL_LIMIT'],
    ['windowMs', 'INCIDENT_REPORT_GLOBAL_WINDOW_MS']
  ]) {
    const raw = env[name];
    if (raw === undefined) continue;
    const value = Number(raw);
    if (typeof raw !== 'string' || raw === '' || /[^0-9]/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error(name + ' 必须为正安全整数');
    }
    rule[field] = value;
  }
  if (override !== undefined) {
    for (const field of ['limit', 'windowMs']) {
      const value = override && override[field];
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error('INCIDENT_REPORT_GLOBAL.' + field + ' 必须为正安全整数');
      }
      rule[field] = value;
    }
  }
  return Object.freeze(rule);
}

// 模块级固定桶保证同进程多次 createApp 仍共用额度。
const incidentReportGlobalLimiter = createRateLimiter();

function hitIncidentReportGlobal(rule) {
  return incidentReportGlobalLimiter.hit('incident_report_global', 'process', rule);
}

function purgeIncidentReportGlobal() {
  incidentReportGlobalLimiter.purge();
}

module.exports = {
  createRateLimiter,
  RATE_RULES,
  readIncidentReportGlobalRule,
  hitIncidentReportGlobal,
  purgeIncidentReportGlobal
};
