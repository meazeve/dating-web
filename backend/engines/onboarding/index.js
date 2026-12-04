// 测试入口 shim（不是业务代码；引擎实现见 index.cjs）。
//
// 背景：本机 Node v24.22.1 执行 `node --test backend/engines/onboarding` 时，
// 会把目录参数当模块路径加载（MODULE_NOT_FOUND），而不是递归发现测试文件。
// 任务书要求的命令必须可用，因此这里提供目录入口：Node 加载本文件后，
// 以独立子进程运行本目录下所有 *.test.cjs（一文件一进程，避免共享状态互相影响）。
//
// 备用命令（不依赖本文件）：node --test "backend/engines/onboarding/**/*.test.cjs"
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
