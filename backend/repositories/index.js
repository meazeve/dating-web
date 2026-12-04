'use strict';

/**
 * 目录入口 shim（不是业务代码）。
 *
 * 背景（契约 §14 #9）：当前 Node v24.22.1 执行 `node --test <目录>` 时不按目录
 * 递归发现测试，而是把目录当成模块加载，直接 MODULE_NOT_FOUND。任务要求
 * `node --test backend/repositories` 必须可用，因此本文件作为目录 main：
 *
 *   1) 作为模块被 require 时：原样转发 ./index.cjs（createRepositories / RepositoryError）；
 *   2) 作为测试入口被 node --test 加载时（NODE_TEST_CONTEXT 存在）：用独立子进程
 *      运行 tests/*.test.cjs，保持“一文件一进程”隔离，并透传退出码。
 *
 * 备用命令（不依赖本文件）：node --test "backend/repositories/tests/*.test.cjs"
 */

const { spawnSync } = require('node:child_process');

const api = require('./index.cjs');

if (process.env.NODE_TEST_CONTEXT) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST')) delete env[key];
  }
  const result = spawnSync(process.execPath, ['--test', 'tests/*.test.cjs'], {
    cwd: __dirname,
    stdio: 'inherit',
    env
  });
  if (result.error) {
    console.error(result.error.message);
    process.exitCode = 1;
  } else if (result.status !== 0) {
    process.exitCode = result.status || 1;
  }
}

module.exports = api;
