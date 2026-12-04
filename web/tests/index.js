// 测试入口 shim（不是业务代码）。
//
// 当前 Node v24.22.1 在执行 `node --test web/tests` 时，把目录参数当模块路径加载，
// 不会递归发现测试文件。根 package.json 的 `test:web` 必须保持
// `node --test web/tests`，所以这里以独立子进程运行同目录测试，保持进程隔离。
//
// 备用命令：node --test "web/tests/**/*.test.cjs"
const { spawnSync } = require('node:child_process');
const { dirname } = require('node:path');

const root = dirname(__filename);
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('NODE_TEST')) delete env[key];
}

const result = spawnSync(process.execPath, ['--test', '*.test.cjs'], {
  cwd: root,
  stdio: 'inherit',
  env
});

if (result.error) {
  console.error(result.error.message);
  process.exitCode = 1;
} else if (result.status !== 0) {
  process.exitCode = result.status || 1;
}
