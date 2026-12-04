'use strict';

/**
 * 每周匹配调度器（产品决策 2026-12-04）
 * ------------------------------------------------------------------
 * 每周一 00:00（Asia/Shanghai，UTC+8）：
 *   1) 清空语义：周键切换到新一周，旧周的 opt-in 记录不再参与候选（不删除，留审计）；
 *   2) 自动报名：把 auto_weekly=true 的用户写入新周 opt-in（幂等）；
 *   3) 触发匹配：调用 engines/matching.run（候选池只含本周已报名用户）。
 *
 * 零依赖：只用注入的 repos / engine / clock / timers，便于测试。
 */

const { isoWeekKey } = require('../core/constants.cjs');

const PRODUCT_UTC_OFFSET_MINUTES = 8 * 60;

/**
 * 下一次「北京时间周一 00:00」的 UTC 时刻。
 * @param {Date} now
 * @param {number} [offsetMinutes]
 * @returns {Date}
 */
function nextWeeklyRunAt(now, offsetMinutes = PRODUCT_UTC_OFFSET_MINUTES) {
  const source = now instanceof Date ? now : new Date();
  // 把 UTC 字段当作「北京墙钟」使用（中国无夏令时，固定 +8）
  const wall = new Date(source.getTime() + offsetMinutes * 60 * 1000);
  const day = wall.getUTCDay(); // 0=Sun, 1=Mon
  const daysUntilMonday = ((8 - day) % 7) || 7; // 周一→7 天后；周日→1 天后
  const nextWall = new Date(wall.getTime());
  nextWall.setUTCDate(wall.getUTCDate() + daysUntilMonday);
  nextWall.setUTCHours(0, 0, 0, 0);
  return new Date(nextWall.getTime() - offsetMinutes * 60 * 1000);
}

/**
 * 执行一次每周任务（可手动补跑）。
 * @param {{repos:object, matchingEngine:object, logger?:object, now:Date, limit?:number}} input
 */
async function runWeeklyTick({ repos, matchingEngine, logger, now, limit = 50 }) {
  const at = now instanceof Date ? now : new Date();
  // 引擎的 limit 是单次 run 的用户上限（1..50），不是候选池上限（pool_limit）。
  const runLimit = Number.isInteger(limit) ? Math.min(50, Math.max(1, limit)) : 50;
  const weekKey = isoWeekKey(at);
  const result = {
    weekKey,
    autoOptedIn: 0,
    autoFailed: [],
    run: null,
    error: null
  };

  // 1) 自动报名（auto_weekly=true）。清空语义由周键切换完成，旧周记录不动。
  if (typeof repos.matching.listAutoWeeklyUserIds === 'function'
    && typeof repos.matching.optInWeekly === 'function') {
    let userIds = [];
    try {
      userIds = await repos.matching.listAutoWeeklyUserIds();
    } catch (error) {
      result.autoFailed.push({ userId: null, reason: 'list_failed', code: error && error.code });
    }
    for (const userId of userIds || []) {
      try {
        await repos.matching.optInWeekly({ userId, weekKey });
        result.autoOptedIn += 1;
      } catch (error) {
        result.autoFailed.push({ userId, reason: 'opt_in_failed', code: error && error.code });
      }
    }
  }

  // 2) 触发匹配（只对本周已报名者生成候选）。
  if (!matchingEngine || typeof matchingEngine.run !== 'function') {
    result.error = 'matching_engine_unavailable';
    return result;
  }
  try {
    const run = await matchingEngine.run({ scope: 'all', limit: runLimit, dryRun: false });
    result.run = {
      runId: run && run.runId ? run.runId : null,
      status: run && run.status ? run.status : 'unknown',
      counts: run && run.counts ? run.counts : null
    };
  } catch (error) {
    result.error = 'run_failed';
    result.errorMessage = error && error.message ? String(error.message).slice(0, 300) : 'unknown';
    if (logger && typeof logger.error === 'function') {
      logger.error('scheduler.run_failed', { weekKey, code: error && error.code });
    }
  }
  return result;
}

/**
 * 启动常驻调度：每次执行后重新计算下一次触发时间（避免漂移）。
 * @param {{repos:object, matchingEngine:object, logger?:object, clock?:Function, setTimeoutImpl?:Function, clearTimeoutImpl?:Function, limit?:number, onTick?:Function}} options
 * @returns {{stop:Function, tickNow:Function, nextRunAt:Date}}
 */
function startWeeklyScheduler(options) {
  const opts = options || {};
  const clock = typeof opts.clock === 'function' ? opts.clock : () => new Date();
  const setTimeoutImpl = opts.setTimeoutImpl || setTimeout;
  const clearTimeoutImpl = opts.clearTimeoutImpl || clearTimeout;
  const logger = opts.logger || null;
  let timer = null;
  let stopped = false;
  let nextRunAt = nextWeeklyRunAt(clock());
  let lastResult = null;

  async function tickNow(now) {
    const at = now instanceof Date ? now : clock();
    const result = await runWeeklyTick({
      repos: opts.repos,
      matchingEngine: opts.matchingEngine,
      logger,
      now: at,
      limit: opts.limit
    });
    lastResult = result;
    if (logger && typeof logger.info === 'function') {
      logger.info('scheduler.tick', {
        weekKey: result.weekKey,
        autoOptedIn: result.autoOptedIn,
        status: result.run ? result.run.status : null,
        error: result.error
      });
    }
    if (typeof opts.onTick === 'function') {
      try { opts.onTick(result); } catch { /* 回调异常不影响调度 */ }
    }
    return result;
  }

  function scheduleNext() {
    if (stopped) return;
    nextRunAt = nextWeeklyRunAt(clock());
    const delay = Math.max(1000, nextRunAt.getTime() - clock().getTime());
    timer = setTimeoutImpl(async () => {
      timer = null;
      try {
        await tickNow();
      } catch (error) {
        if (logger && typeof logger.error === 'function') {
          logger.error('scheduler.tick_unhandled', { code: error && error.code });
        }
      }
      scheduleNext();
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    if (logger && typeof logger.info === 'function') {
      logger.info('scheduler.scheduled', { nextRunAt: nextRunAt.toISOString() });
    }
  }

  scheduleNext();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeoutImpl(timer);
      timer = null;
    },
    tickNow,
    get nextRunAt() {
      return nextRunAt;
    },
    get lastResult() {
      return lastResult;
    }
  };
}

const PRODUCT_TIMEZONE = Object.freeze({
  name: 'Asia/Shanghai',
  utcOffsetMinutes: PRODUCT_UTC_OFFSET_MINUTES
});

module.exports = {
  nextWeeklyRunAt,
  runWeeklyTick,
  startWeeklyScheduler,
  PRODUCT_TIMEZONE,
  PRODUCT_UTC_OFFSET_MINUTES
};
