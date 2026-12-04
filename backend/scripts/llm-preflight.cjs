'use strict';

/**
 * 启动前预检：只读、不联网、不打印任何密钥值。
 *
 *   node backend/scripts/llm-preflight.cjs            # 读仓库根 .env（env 优先）
 *   LLM_PROVIDER=deepseek ... node backend/scripts/llm-preflight.cjs
 *   node backend/scripts/llm-preflight.cjs --json
 *
 * 做三件事：
 *   1) 把 .env + 环境变量合并后交给 backend/llm/config.cjs 做**与线上同一套**校验；
 *   2) 打印每个路由的 provider / model / 值来源 / 是否已核价；
 *   3) 打印每个被引用 provider 的 key 状态：只显示「已配置 / 缺失」和**变量名**，
 *      值只显示长度与前 4 位（不显示后段，不显示完整值）。
 *
 * 退出码：0 = 配置可用；1 = 配置不可用（原因见输出）。
 */

const path = require('node:path');
const { loadEnvFile } = require('../llm/env-file.cjs');

const ROOT = path.join(__dirname, '..', '..');

/** 值本身的指纹：长度 + 前 4 位。够判断「是不是同一个 key」，不足以还原。 */
function fingerprint(value) {
  if (!value) return null;
  const shown = value.length > 4 ? `${value.slice(0, 4)}…` : '****';
  return `${shown}（${value.length} 位）`;
}

function resolveEnvFile(procEnv) {
  const base = procEnv || process.env;
  const explicit = String(base.LLM_ENV_FILE || '').trim();
  const filePath = explicit ? path.resolve(explicit) : path.join(ROOT, '.env');
  return { env: Object.assign({}, loadEnvFile(filePath), base), filePath, explicit: Boolean(explicit) };
}

function collectIssues(config, env) {
  const issues = [];
  if (!String(env.LLM_PROVIDER || '').trim()) {
    issues.push({
      level: 'warn',
      message:
        'LLM_PROVIDER 未设置：引擎会降级（onboarding 返回 NOT_IMPLEMENTED，匹配跳过对话），' +
        '但后台仍要能加载配置快照才能看用量。生产务必显式设置。',
    });
  }
  for (const purpose of Object.values(config.routes || {})) {
    if (purpose.provider === 'deepseek' && purpose.model) {
      const isChat = !/embedding/i.test(purpose.model);
      if (isChat) continue;
    }
  }
  if (config.routes && config.routes.embedding && config.routes.embedding.provider === 'deepseek') {
    issues.push({
      level: 'error',
      message: 'embedding 用途被路由到 deepseek，但 DeepSeek 没有 embedding 模型；用 LLM_PROVIDER_EMBEDDING=zhipu。',
    });
  }
  if (config.providers) {
    for (const [name, creds] of Object.entries(config.providers)) {
      if (!creds.apiKey && name !== 'local') {
        issues.push({ level: 'error', message: `provider "${name}" 缺少密钥：${creds.apiKeyEnv}` });
      }
    }
  }
  return issues;
}

function describeRouting(config) {
  const rows = [];
  const registered = (() => {
    try {
      const { MODELS } = require('../llm/models.cjs');
      return new Set(Object.keys(MODELS));
    } catch {
      return new Set();
    }
  })();
  for (const [purpose, route] of Object.entries(config.routes || {})) {
    const creds = (config.providers && config.providers[route.provider]) || {};
    rows.push({
      purpose,
      provider: route.provider,
      model: route.model,
      source: config.routeSources ? config.routeSources[purpose] : null,
      priced: registered.has(route.model),
      apiKeyEnv: creds.apiKeyEnv || null,
      apiKeyConfigured: Boolean(creds.apiKey),
      apiKeyFingerprint: fingerprint(creds.apiKey),
      baseUrlEnv: creds.baseUrlEnv || null,
    });
  }
  return rows;
}

function main(argv) {
  const json = argv.includes('--json');
  const { env, filePath, explicit } = resolveEnvFile(process.env);

  let config;
  try {
    config = require('../llm/config.cjs').loadConfig(env);
  } catch (error) {
    const message = String((error && error.message) || 'unknown');
    if (json) {
      console.log(JSON.stringify({ ok: false, message }, null, 2));
    } else {
      console.error(`[llm-preflight] 配置不可用：${message}`);
      console.error(`[llm-preflight] 读取来源：${explicit ? filePath : `${filePath}（存在时）`} + 进程环境变量`);
    }
    process.exitCode = 1;
    return;
  }

  const routes = describeRouting(config);
  const issues = collectIssues(config, env);
  const report = {
    ok: issues.every(issue => issue.level !== 'error'),
    envFile: filePath,
    defaultProvider: config.provider,
    budgetCny: config.budgetCny,
    budgetMaxUnpricedCalls: config.budgetMaxUnpricedCalls,
    allowUnregisteredModels: config.allowUnregisteredModels,
    routes,
    issues,
  };

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }

  console.log(`[llm-preflight] 配置来源：${explicit ? filePath : `${filePath}（存在时）`} + 进程环境变量（env 优先）`);
  console.log(`[llm-preflight] 默认 provider：${config.provider}`);
  console.log('[llm-preflight] 路由：');
  for (const row of routes) {
    const key = row.apiKeyConfigured ? `已配置 ${row.apiKeyFingerprint}` : `缺失（需 ${row.apiKeyEnv}）`;
    console.log(
      `  - ${row.purpose.padEnd(12)} ${row.provider}/${row.model}` +
        `  来源=${row.source}  ${row.priced ? '已核价' : '未核价(cost_cny=null)'}  key=${key}`
    );
  }
  console.log(
    `[llm-preflight] 预算：${config.budgetCny === null ? '不封顶' : `¥${config.budgetCny}`}` +
      `  未计价上限=${config.budgetMaxUnpricedCalls === null ? '不限制' : config.budgetMaxUnpricedCalls}` +
      `  未登记模型=${config.allowUnregisteredModels ? '放行' : '拒绝'}`
  );
  for (const issue of issues) {
    console.log(`[llm-preflight] ${issue.level === 'error' ? '✖' : '⚠'} ${issue.message}`);
  }
  console.log(report.ok ? '[llm-preflight] 结论：配置可用' : '[llm-preflight] 结论：配置不可用');
  if (!report.ok) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { resolveEnvFile, describeRouting, collectIssues, fingerprint };
