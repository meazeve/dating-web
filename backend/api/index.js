// 测试入口垫片（shim）。
// Node 24 的 `node --test <目录>` 会把目录当作单个测试文件直接执行，
// 不会递归收集 *.test.cjs；这里按顺序 require 同目录下的测试文件，
// 使契约要求的 `node --test backend/api` 可以直接跑通。
// 生产启动请使用 `node backend/api/server.cjs`。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const TEST_FILES = [
  './api-auth.test.cjs',
  './api-profile.test.cjs',
  './api-onboarding.test.cjs',
  './api-matches.test.cjs',
  './api-dates.test.cjs',
  './api-safety-extra.test.cjs',
];

for (const file of TEST_FILES) {
  require(file);
}
