'use strict';

/**
 * 仓储层工厂
 * ------------------------------------------------------------------
 * 契约见 docs/MVP_CONTRACT.md §10。零第三方依赖，CommonJS，全部 async。
 *
 *   const { createRepositories, RepositoryError } = require('./backend/repositories');
 *   const repos = createRepositories({ driver: 'memory', env: process.env, logger, clock });
 *
 * driver:
 *   - 'memory'   : 纯内存 Map，镜像 SQL 约束（测试 / REPOSITORY_DRIVER=memory）
 *   - 'supabase' : Node 内置 fetch 调 PostgREST，只用 service_role key（仅服务端）
 *
 * 约定：
 *   - 时间一律 clock.now()，禁止在仓储内部直接 Date.now()；
 *   - 写方法必须带 userId，且校验归属；
 *   - 失败统一抛 RepositoryError（code 见 backend/core/constants.cjs API_ERRORS）；
 *   - 仓储不做业务授权（API/engine 负责），但跨用户误写必须被拒。
 */

const shared = require('./shared.cjs');
const { RepositoryError, defaultClock, defaultLogger, repoError } = shared;

/**
 * @param {{driver?:'memory'|'supabase', env?:object, logger?:object, clock?:{now:()=>Date}}} opts
 * @returns {object} RepositorySet（见契约 §10.2）
 */
function createRepositories(opts = {}) {
  const env = opts.env || process.env || {};
  const logger = opts.logger || defaultLogger();
  const clock = opts.clock || defaultClock();

  if (!clock || typeof clock.now !== 'function') {
    throw repoError('VALIDATION_ERROR', 'clock.now() 必须存在', { field: 'clock' });
  }
  const driver = String(opts.driver || env.REPOSITORY_DRIVER || 'memory').toLowerCase();

  if (driver === 'memory') {
    // eslint-disable-next-line global-require
    const { createMemoryRepositories } = require('./memory/index.cjs');
    return createMemoryRepositories({ env, logger, clock, RepositoryError, shared });
  }
  if (driver === 'supabase') {
    // eslint-disable-next-line global-require
    const { createSupabaseRepositories } = require('./supabase/index.cjs');
    return createSupabaseRepositories({ env, logger, clock, RepositoryError, shared });
  }
  throw repoError('VALIDATION_ERROR', `未知仓储 driver：${driver}`, { field: 'driver' });
}

module.exports = { createRepositories, RepositoryError };
