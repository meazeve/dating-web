#!/usr/bin/env node
'use strict';

/**
 * 每周匹配调度进程（产品决策 2026-12-04）
 * ------------------------------------------------------------------
 *   node backend/scripts/matcher.cjs          # 常驻：每周一 00:00（北京时间）
 *   node backend/scripts/matcher.cjs --once   # 立即执行一次（手动补跑 / 验证）
 *
 * 每次 tick：
 *   1) 周键切到新一周（旧周报名自然失效 = 池子清空）；
 *   2) auto_weekly=true 的用户自动报名本周；
 *   3) 触发 matching engine（候选池只含本周已报名用户）。
 *
 * 环境变量：REPOSITORY_DRIVER / LLM_PROVIDER / MATCHER_LIMIT / 仓库根 .env
 * 安全：不写文件、不打印密钥；结果 JSON 输出到 stdout。
 */

const path = require('node:path');
const { createRuntime } = require('../bootstrap/runtime.cjs');
const { loadEnvFile } = require('../llm/env-file.cjs');
const { runWeeklyTick, startWeeklyScheduler } = require('../bootstrap/scheduler.cjs');

function createLogger() {
  return {
    info: (...args) => console.log('[matcher]', ...args),
    warn: (...args) => console.warn('[matcher]', ...args),
    error: (...args) => console.error('[matcher]', ...args),
    debug: () => {}
  };
}

function buildRuntime(env, logger, clock) {
  return createRuntime({
    driver: env.REPOSITORY_DRIVER === 'supabase' ? 'supabase' : 'memory',
    env,
    logger,
    clock
  });
}

async function main() {
  const logger = createLogger();
  const clock = () => new Date();
  const fileEnv = loadEnvFile(path.join(__dirname, '..', '..', '.env'));
  const env = Object.assign({}, fileEnv, process.env);
  const runtime = buildRuntime(env, logger, clock);
  try {
    await runtime.refreshConfig();
  } catch (error) {
    logger.warn('配置快照加载失败（使用默认值继续）', { code: error && error.code });
  }

  const limit = Number.parseInt(env.MATCHER_LIMIT || '50', 10);
  const once = process.argv.includes('--once');

  if (once) {
    const result = await runWeeklyTick({
      repos: runtime.repos,
      matchingEngine: runtime.engines.matching,
      logger,
      now: clock(),
      limit
    });
    console.log(JSON.stringify({ mode: 'once', ...result }, null, 2));
    process.exit(result.error ? 1 : 0);
  }

  const scheduler = startWeeklyScheduler({
    repos: runtime.repos,
    matchingEngine: runtime.engines.matching,
    logger,
    clock,
    limit
  });
  console.log('[matcher] started; next run at ' + scheduler.nextRunAt.toISOString() + ' (Asia/Shanghai Monday 00:00)');

  const shutdown = signal => {
    logger.info('收到 ' + signal + '，停止调度');
    scheduler.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(error => {
  console.error('[matcher] 启动失败：' + (error && error.message ? error.message : 'unknown'));
  process.exit(1);
});
