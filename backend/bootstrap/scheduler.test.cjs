'use strict';

/**
 * 每周调度器单测（不联网、不真实计时）
 * 覆盖：下周一 00:00（北京时间）计算、tick 自动报名 + 触发匹配、常驻调度编排。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { nextWeeklyRunAt, runWeeklyTick, startWeeklyScheduler } = require('./scheduler.cjs');

test('nextWeeklyRunAt：周五 → 下周一 00:00 北京时间（UTC 周日 16:00）', () => {
  const next = nextWeeklyRunAt(new Date('2026-12-04T10:00:00Z')); // 北京周五 18:00
  assert.equal(next.toISOString(), '2026-12-06T16:00:00.000Z');
});

test('nextWeeklyRunAt：北京周日 23:59 → 1 分钟后（周一 00:00）', () => {
  const next = nextWeeklyRunAt(new Date('2026-12-06T15:59:00Z'));
  assert.equal(next.toISOString(), '2026-12-06T16:00:00.000Z');
});

test('nextWeeklyRunAt：北京周一 00:00 刚过 → 下周一（7 天后）', () => {
  const next = nextWeeklyRunAt(new Date('2026-12-06T16:00:00Z'));
  assert.equal(next.toISOString(), '2026-12-13T16:00:00.000Z');
});

test('runWeeklyTick：自动报名 auto 用户 + 触发匹配，周键按北京时间', async () => {
  const opted = [];
  const repos = {
    matching: {
      async listAutoWeeklyUserIds() { return ['u1', 'u2']; },
      async optInWeekly({ userId, weekKey }) { opted.push({ userId, weekKey }); }
    }
  };
  let runInput = null;
  const matchingEngine = {
    async run(input) {
      runInput = input;
      return { runId: 'run-1', status: 'succeeded', counts: { matchesPublished: 1 } };
    }
  };

  const result = await runWeeklyTick({
    repos,
    matchingEngine,
    now: new Date('2026-12-04T10:00:00Z') // 北京周五
  });

  assert.equal(result.weekKey, '2026-11-30');
  assert.equal(result.autoOptedIn, 2);
  assert.deepEqual(opted.map(item => item.userId), ['u1', 'u2']);
  assert.equal(opted[0].weekKey, '2026-11-30');
  assert.equal(runInput.scope, 'all');
  assert.equal(result.run.status, 'succeeded');
  assert.equal(result.error, null);
});

test('runWeeklyTick：单个自动报名失败不阻断其他用户与匹配运行', async () => {
  const repos = {
    matching: {
      async listAutoWeeklyUserIds() { return ['bad', 'good']; },
      async optInWeekly({ userId }) {
        if (userId === 'bad') {
          const error = new Error('boom');
          error.code = 'CONFLICT';
          throw error;
        }
      }
    }
  };
  const matchingEngine = { async run() { return { runId: 'r', status: 'succeeded', counts: {} }; } };

  const result = await runWeeklyTick({ repos, matchingEngine, now: new Date('2026-12-04T10:00:00Z') });
  assert.equal(result.autoOptedIn, 1);
  assert.equal(result.autoFailed.length, 1);
  assert.equal(result.autoFailed[0].userId, 'bad');
  assert.equal(result.run.status, 'succeeded');
});

test('runWeeklyTick：匹配引擎不可用 → error 明确', async () => {
  const repos = { matching: { async listAutoWeeklyUserIds() { return []; } } };
  const result = await runWeeklyTick({ repos, matchingEngine: null, now: new Date('2026-12-04T10:00:00Z') });
  assert.equal(result.error, 'matching_engine_unavailable');
});

test('startWeeklyScheduler：按到下周一的毫秒数排程，stop 清理定时器', async () => {
  const timers = [];
  let cleared = false;
  const ticks = [];
  const repos = {
    matching: {
      async listAutoWeeklyUserIds() { return []; },
      async optInWeekly() {}
    }
  };
  const matchingEngine = { async run() { return { runId: 'r', status: 'succeeded', counts: {} }; } };

  const scheduler = startWeeklyScheduler({
    repos,
    matchingEngine,
    clock: () => new Date('2026-12-04T10:00:00Z'),
    setTimeoutImpl: (fn, delay) => {
      timers.push({ fn, delay });
      return { unref() {} };
    },
    clearTimeoutImpl: () => { cleared = true; },
    onTick: result => ticks.push(result)
  });

  assert.equal(timers.length, 1);
  // 周五 18:00 → 下周一 00:00（北京）= 54 小时
  assert.equal(timers[0].delay, 54 * 3600 * 1000);

  const manual = await scheduler.tickNow();
  assert.equal(manual.weekKey, '2026-11-30');
  assert.equal(ticks.length, 1);

  scheduler.stop();
  assert.equal(cleared, true);
});
