'use strict';

// 启动入口：node backend/admin/run.cjs
// 配置来源（优先级从高到低）：
//   1. 进程环境变量；
//   2. 仓库根 `.env`（gitignored，本地开发用；不会覆盖已存在的环境变量）；
//   3. `ADMIN_ENV_FILE` 指定的显式文件（只读这一个；读不到直接报错，不静默回退）。
// 必须先设置 ADMIN_OPS_PATH / ADMIN_SUPPORT_PATH / SUPABASE_URL / SUPABASE_SECRET_KEY。
// 路径缺失时直接拒绝启动——不回退到任何可猜的默认值。
// model / provider 的 api_key 同样只来自 env（ZHIPU_API_KEY / DEEPSEEK_API_KEY /
// LOCAL_LLM_API_KEY / LLM_API_KEY_<NAME>）：**后台永远不显示明文 key，也不接受写入 key**，
// 只显示"是否已配置 + 需要配哪个变量名"。

const path = require('node:path');
const { createAdminServer } = require('./server.cjs');
const { loadConfig } = require('./config.cjs');
const { loadEnvFile } = require('../llm/env-file.cjs');

/**
 * 组装配置来源：环境变量优先，其次 .env 文件。
 * 显式指定 ADMIN_ENV_FILE 时只信它：读不到就抛错，而不是悄悄用仓库根 .env。
 * @param {NodeJS.ProcessEnv} [procEnv]
 * @returns {{ env: object, sources: string[] }}
 */
function resolveEnv(procEnv) {
  const base = procEnv || process.env;
  const explicit = (base.ADMIN_ENV_FILE || '').trim();
  const sources = [];
  let merged;
  if (explicit) {
    const filePath = path.resolve(explicit);
    const fileEnv = loadEnvFile(filePath);
    if (Object.keys(fileEnv).length === 0) {
      throw new Error(`ADMIN_ENV_FILE 指向的文件不可读或为空：${filePath}`);
    }
    merged = Object.assign({}, fileEnv, base);
    sources.push(filePath);
  } else {
    const filePath = path.join(__dirname, '..', '..', '.env');
    const fileEnv = loadEnvFile(filePath);
    merged = Object.assign({}, fileEnv, base);
    if (Object.keys(fileEnv).length > 0) sources.push(filePath);
  }
  delete merged.ADMIN_ENV_FILE;
  return { env: merged, sources };
}

function main() {
  let config;
  let sources;
  try {
    const resolved = resolveEnv(process.env);
    sources = resolved.sources;
    config = loadConfig(resolved.env);
  } catch (error) {
    console.error(`[admin] 启动失败：${error.message}`);
    process.exit(1);
  }

  for (const file of sources) console.error(`[admin] 已读取配置文件：${file}`);

  const server = createAdminServer({
    config,
    log: (...args) => console.error('[admin]', ...args),
  });

  server.listen(config.port, config.host, () => {
    const origin = `http://${config.host}:${server.address().port}`;
    console.log(`[admin] 运维后台：${origin}/${config.opsPath}/`);
    console.log(`[admin] 客服后台：${origin}/${config.supportPath}/`);
    console.log('[admin] 隐藏路径只是不公开入口；真正的门是服务端角色校验。');
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}

if (require.main === module) main();

module.exports = { resolveEnv, main };
