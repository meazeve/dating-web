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
  MATCHING_RUN: Object.freeze({ limit: 5, windowMs: 60 * 60_000 })
});

module.exports = { createRateLimiter, RATE_RULES };
