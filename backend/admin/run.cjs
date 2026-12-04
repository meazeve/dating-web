'use strict';

// 启动入口：node backend/admin/run.cjs
// 必须先设置 ADMIN_OPS_PATH / ADMIN_SUPPORT_PATH / SUPABASE_URL / SUPABASE_SECRET_KEY。
// 路径缺失时直接拒绝启动——不回退到任何可猜的默认值。

const { createAdminServer } = require('./server.cjs');
const { loadConfig } = require('./config.cjs');

function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(`[admin] 启动失败：${error.message}`);
    process.exit(1);
  }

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

main();
