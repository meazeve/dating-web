'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveEnv } = require('./run.cjs');

test('环境变量优先于 .env 文件', () => {
  const { env, sources } = resolveEnv({
    ADMIN_OPS_PATH: 'from-process-0123456789',
    ADMIN_PORT: '9999',
  });
  // 仓库根 .env 存在时会被读取（本地开发），但不覆盖已有环境变量。
  assert.equal(env.ADMIN_OPS_PATH, 'from-process-0123456789');
  assert.equal(env.ADMIN_PORT, '9999');
  assert.ok(Array.isArray(sources));
  // 未在环境变量中设置的键允许从 .env 补齐（存在时）。
  if (env.ADMIN_SUPPORT_PATH !== undefined) {
    assert.equal(fs.existsSync(path.join(__dirname, '..', '..', '.env')), true);
  }
});

test('ADMIN_ENV_FILE 指向的文件被读取，且环境变量仍优先', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-env-'));
  const file = path.join(dir, 'custom.env');
  try {
    fs.writeFileSync(file, [
      '# comment',
      'ADMIN_OPS_PATH=file-ops-0123456789',
      'ADMIN_SUPPORT_PATH="file-support-0123456789"',
      'ADMIN_PORT=7777',
    ].join('\n'));
    const { env, sources } = resolveEnv({ ADMIN_ENV_FILE: file, ADMIN_PORT: '8888' });
    assert.equal(env.ADMIN_OPS_PATH, 'file-ops-0123456789');
    assert.equal(env.ADMIN_SUPPORT_PATH, 'file-support-0123456789');
    assert.equal(env.ADMIN_PORT, '8888');
    assert.equal(env.ADMIN_ENV_FILE, undefined);
    assert.deepEqual(sources, [file]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ADMIN_ENV_FILE 不可读时报错，而不是静默回退到仓库根 .env', () => {
  assert.throws(
    () => resolveEnv({ ADMIN_ENV_FILE: path.join(os.tmpdir(), 'definitely-missing-admin.env') }),
    /ADMIN_ENV_FILE/
  );
});
