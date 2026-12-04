// 测试入口 shim（不是业务代码）。
//
// 背景：当前环境 Node v24.22.1 在执行 `node --test backend` 时，把目录参数
// 当成模块路径加载，直接报 MODULE_NOT_FOUND，而不是递归发现测试文件。
// 根 package.json 的 `test` 脚本必须保持 `node --test backend`，所以这里提供
// 一个目录入口：Node 加载本文件后，再以独立子进程运行同一目录下所有测试。
//
// 为什么用子进程而不是 import：现有 admin/llm/matching 测试共享进程会争用端口/环境，
// 必须保持“一文件一进程”的隔离，否则会出现假失败。
//
// 备用命令（不依赖本文件）：见 README.md 的“测试”一节。
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('NODE_TEST')) delete env[key];
}

const result = spawnSync(process.execPath, ['--test', '**/*.test.cjs'], {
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
