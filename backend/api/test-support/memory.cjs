'use strict';

/**
 * 测试 / 无 Lane A 时的最小 fake 仓储（Lane D）
 * ------------------------------------------------------------------
 * 契约：docs/MVP_CONTRACT.md §10.2（最小集 + 少量可选扩展）
 * - 仅在测试与 REPOSITORY_DRIVER=memory 且 Lane A 仓储不可用时使用；
 * - 不连数据库、不发网络请求；不得用于生产；
 * - 实现在 dev/memory-repositories.cjs（历史路径），本文件只是规范入口，
 *   集成线替换为真实 backend/repositories/index.cjs 后仍然可用。
 */

const { createMemoryRepositories, RepositoryError, TERMINAL_MATCH } = require('../dev/memory-repositories.cjs');

module.exports = { createMemoryRepositories, RepositoryError, TERMINAL_MATCH };
