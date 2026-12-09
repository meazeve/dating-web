#!/usr/bin/env node
'use strict';

/**
 * 产品 API 启动入口（Lane D + 集成线组合根）
 * 契约：MVP_CONTRACT.md §12.1 / §12.2 / §12.3
 *
 *   node backend/api/server.cjs
 *
 * - 只从环境变量读取配置，不写文件，不打印任何密钥。
 * - 组合根在 backend/bootstrap/runtime.cjs：repositories + onboarding + matching/dialogue
 *   + safety + createApp + 可选 mock LLM（LLM_PROVIDER=mock）。
 * - REPOSITORY_DRIVER=memory 时可无数据库运行；演示用户走仓储 confirm，真正入池。
 * - 启动自检失败时明确报错并以退出码 1 退出。
 */

const http = require('node:http');
const path = require('node:path');
const { createRuntime } = require('../bootstrap/runtime.cjs');
const { seedConfirmedProfile } = require('../bootstrap/seed.cjs');
const { loadEnvFile } = require('../llm/env-file.cjs');
const { purgeIncidentReportGlobal } = require('./rate-limit.cjs');

/**
 * 内存驱动的演示画像（2 个用户）。经 `seedConfirmedProfile` 写入，
 * 状态为 S5（已确认已入池），可直接参与 /api/matching/run。
 */
const DEMO_USERS = Object.freeze([
  {
    userId: '11111111-1111-4111-8111-111111111111',
    email: 'demo-f@example.com',
    tags: ['看展', '徒步'],
    fields: {
      display_name: '阿岚',
      gender: 'female',
      birth_date: '1996-05-12',
      city: '上海',
      height_cm: 168,
      education_level: 'master',
      occupation: '产品经理',
      relationship_status: ['long_term'],
      wants_kids: 'maybe',
      bio_text: '喜欢看展和徒步，周末常去苏州河边散步。',
      expect_text: '希望遇到愿意沟通、生活节奏接近的人。',
      gender_preference: ['male']
    }
  },
  {
    userId: '22222222-2222-4222-8222-222222222222',
    email: 'demo-m@example.com',
    tags: ['摄影', '城市漫步'],
    fields: {
      display_name: '小林',
      gender: 'male',
      birth_date: '1995-08-20',
      city: '上海',
      height_cm: 178,
      education_level: 'bachelor',
      occupation: '建筑设计师',
      relationship_status: ['long_term'],
      wants_kids: 'yes',
      bio_text: '做建筑设计，喜欢城市漫步和摄影。',
      expect_text: '想认识对生活有热情、愿意一起规划未来的人。',
      gender_preference: ['female']
    }
  }
]);

async function seedDemoData({ repos, logger }) {
  const created = [];
  for (const demo of DEMO_USERS) {
    try {
      const result = await seedConfirmedProfile({
        repos,
        userId: demo.userId,
        email: demo.email,
        fields: demo.fields,
        tags: demo.tags,
        logger
      });
      if (repos.notifications && typeof repos.notifications.create === 'function') {
        await repos.notifications.create({
          userId: demo.userId,
          type: 'system',
          title: '欢迎使用演示环境',
          body: '这是本地内存演示数据，可用 x-dev-user-id 直接访问。',
          payload: null
        });
      }
      created.push({ userId: demo.userId, admitted: result.admitted, state: result.state });
    } catch (error) {
      logger.warn('演示数据写入失败（继续启动）', { userId: demo.userId, code: error && error.code });
    }
  }
  if (created.length > 0) {
    logger.info('demo 用户已就绪', {
      count: created.length,
      admitted: created.filter(item => item.admitted).length,
      note: 'ALLOW_DEV_AUTH=1 + x-dev-user-id 使用；已入池可直接跑 /api/matching/run'
    });
  }
  return created;
}

function createLogger() {
  return {
    info: (...args) => console.log('[api]', ...args),
    warn: (...args) => console.warn('[api]', ...args),
    error: (...args) => console.error('[api]', ...args),
    debug: () => {}
  };
}

/**
 * 同步组装（启动自检失败会同步 throw，测试依赖这一行为）。
 * 返回 runtime；调用方应 `await runtime.refreshConfig()` 后再 listen。
 */
function buildDependencies(env, opts) {
  const options = opts || {};
  const logger = options.logger || createLogger();
  const clock = options.clock || (() => new Date());
  return createRuntime({
    driver: env.REPOSITORY_DRIVER === 'supabase' ? 'supabase' : 'memory',
    env,
    logger,
    clock,
    llm: options.llm
  });
}

async function main() {
  // 先读仓库根 .env（gitignored），process.env 优先；只用于本地开发。
  const fileEnv = loadEnvFile(path.join(__dirname, '..', '..', '.env'));
  const env = Object.assign({}, fileEnv, process.env);
  let runtime;
  try {
    runtime = buildDependencies(env);
  } catch (error) {
    console.error('[api] 启动自检失败：' + (error && error.message ? error.message : 'unknown'));
    process.exit(1);
  }
  const logger = runtime.logger;
  try {
    await runtime.refreshConfig();
  } catch (error) {
    logger.warn('配置快照加载失败（使用默认值继续）', { code: error && error.code });
  }

  if (!runtime.auth.configured) {
    logger.warn('SUPABASE_URL / SUPABASE_ANON_KEY 缺失：受保护接口将 401（云端阻塞）');
  }
  if (env.ALLOW_DEV_AUTH === '1') logger.warn('ALLOW_DEV_AUTH=1：仅允许回环地址的调试身份');
  if (runtime.llm) logger.info(`LLM provider=${String(env.LLM_PROVIDER || 'unknown').toLowerCase()}（${String(env.LLM_PROVIDER || '').toLowerCase() === 'mock' ? '确定性，不联网' : '真实模型'}）`);
  if (
    env.NODE_ENV === 'production'
    && runtime.llm
    && String(env.LLM_PROVIDER || '').toLowerCase() !== 'mock'
    && String(env.LLM_BUDGET_CNY ?? '').trim() === ''
    && String(env.LLM_BUDGET_MAX_UNPRICED_CALLS ?? '').trim() === ''
  ) {
    logger.warn(
      'LLM_BUDGET_CNY 与 LLM_BUDGET_MAX_UNPRICED_CALLS 均未配置：当前 LLM 额度无限（不封顶）。'
      + '此 warning 仅为提示，不阻止启动；预算计量仍为单进程内存状态，进程重启后重置，多进程不共享。'
    );
  }

  if (runtime.driver === 'memory' && env.SEED_DEMO !== '0') {
    try {
      await seedDemoData({ repos: runtime.repos, logger });
    } catch (error) {
      logger.warn('演示数据初始化失败（继续启动）', { code: error && error.code });
    }
  }

  const port = Number.parseInt(env.API_PORT || env.PORT || '8787', 10);
  const host = env.API_HOST || '127.0.0.1';
  const server = http.createServer(runtime.app.handler);
  const limiterPurgeTimer = setInterval(() => {
    runtime.app.limiter.purge();
    purgeIncidentReportGlobal();
  }, 10 * 60 * 1000);
  if (limiterPurgeTimer.unref) limiterPurgeTimer.unref();
  server.once('close', () => clearInterval(limiterPurgeTimer));

  // 可选：同进程内启用「每周一 00:00（北京时间）自动报名 + 触发匹配」。
  // 生产更推荐独立进程 `node backend/scripts/matcher.cjs`，避免随 API 重启丢调度。
  let scheduler = null;
  if (env.MATCHER_SCHEDULER === '1') {
    try {
      const { startWeeklyScheduler } = require('../bootstrap/scheduler.cjs');
      scheduler = startWeeklyScheduler({
        repos: runtime.repos,
        matchingEngine: runtime.engines.matching,
        logger,
        clock: runtime.clock,
        limit: Number.parseInt(env.MATCHER_LIMIT || '50', 10)
      });
      logger.info('每周匹配调度已启用（Asia/Shanghai 周一 00:00）', {
        nextRunAt: scheduler.nextRunAt.toISOString()
      });
    } catch (error) {
      logger.warn('每周匹配调度启动失败（API 继续运行）', { code: error && error.code });
    }
  }

  server.on('error', error => {
    if (error && error.code === 'EADDRINUSE') {
      console.error('[api] 端口 ' + port + ' 已被占用，退出');
    } else {
      console.error('[api] HTTP 服务错误：' + (error && error.code ? error.code : 'unknown'));
    }
    process.exit(1);
  });

  // 状态维护：每 10 分钟清理一次（等待表态超时 → expired；约会取消后长期无新提案 → cancelled）。
  // MATCH_SWEEP=0 可关闭（本地调试/测试）。
  if (runtime.driver !== 'memory' && env.MATCH_SWEEP !== '0') {
    const sweep = async () => {
      try {
        if (runtime.engines.matching && typeof runtime.engines.matching.expireStale === 'function') {
          await runtime.engines.matching.expireStale({ now: runtime.clock() });
        }
        if (runtime.repos.matching && typeof runtime.repos.matching.expireCancelledMatches === 'function') {
          const cfg = await runtime.config.get('matching.cancelled_expiry_hours', null);
          const hours = cfg && Number.isFinite(Number(cfg.hours)) ? Number(cfg.hours) : 72;
          const expired = await runtime.repos.matching.expireCancelledMatches({ hours });
          if (Array.isArray(expired) && expired.length > 0) {
            logger.info('matching.expired_after_cancelled_date', { count: expired.length });
          }
        }
      } catch (error) {
        logger.warn('match_sweep_failed', {
          code: error && error.code,
          name: error && error.name,
          message: error && error.message ? String(error.message).slice(0, 200) : undefined
        });
      }
    };
    const sweepTimer = setInterval(sweep, 10 * 60 * 1000);
    if (sweepTimer.unref) sweepTimer.unref();
    const sweepFirst = setTimeout(sweep, 30 * 1000);
    if (sweepFirst.unref) sweepFirst.unref();
  }

  server.listen(port, host, () => {
    logger.info(
      'listening on http://' + host + ':' + port
      + ' driver=' + runtime.driver
      + ' llm=' + (runtime.llm ? String(env.LLM_PROVIDER || 'configured').toLowerCase() : 'off')
      + ' devAuth=' + (runtime.auth.devAuthEnabled ? 'on' : 'off')
    );
  });

  const shutdown = signal => {
    logger.info('收到 ' + signal + '，正在关闭');
    clearInterval(limiterPurgeTimer);
    if (scheduler) scheduler.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return server;
}

if (require.main === module) {
  main().catch(error => {
    console.error('[api] 启动失败：' + (error && error.message ? error.message : 'unknown'));
    process.exit(1);
  });
}

module.exports = { buildDependencies, main, seedDemoData, DEMO_USERS, createLogger };
