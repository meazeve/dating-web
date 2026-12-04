'use strict';

// 隐藏后台的运行配置。全部来自环境变量，仓库里不硬编码任何路径或密钥。
//
// 安全前提（重要）：隐藏 URL 只是"不公开入口"，不等于访问控制。
// 真正的门是服务端：登录 + service_role 查角色表 + 每个接口的权限校验。
// 猜到路径但没有正确角色的人，一律 403。

const PATH_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

// 明显可猜的路径直接拒绝，避免运维把"隐藏"做成"公开"。
const FORBIDDEN_PATHS = new Set([
  'admin', 'admin', 'ops', 'support', 'admin_ops', 'admin_support',
  'adminops', 'adminsupport', 'backend', 'console', 'manage', 'staff',
]);

function requirePath(env, name) {
  const raw = (env[name] || '').trim();
  if (!raw) {
    throw new Error(`${name} 未设置：隐藏后台拒绝启动（绝不回退到可猜的默认路径）`);
  }
  if (!PATH_PATTERN.test(raw)) {
    throw new Error(`${name} 必须是 16-64 位的 [A-Za-z0-9_-] 随机串`);
  }
  if (FORBIDDEN_PATHS.has(raw.toLowerCase())) {
    throw new Error(`${name} 过于可猜，请换随机串`);
  }
  return raw;
}

function requireSecret(env, name) {
  const value = (env[name] || '').trim();
  if (!value) throw new Error(`${name} 未设置`);
  return value;
}

/**
 * 把 SUPABASE_URL 归一成**项目根**（scheme://host）。
 *
 * 粘贴 Supabase 控制台地址时最常见的错是带上 `/rest/v1/`（或 `/auth/v1`）：
 * 各调用点都是 `new URL('/rest/v1/...', base)` 这种**根相对**拼接，如果 base 里已经带了
 * `/rest/v1`，路径部分会被整个丢弃 —— 结果恰好还能用。但 admin 的 `base.origin` 又只取 origin，
 * 所以两种写法表现不一致、排错困难。这里统一砍掉多余的路径，让"带不带 /rest/v1"结果相同。
 * 反过来，如果填的是别的项目路径（不是 rest/v1 或 auth/v1），说明粘错了东西，直接拒绝。
 */
function normalizeSupabaseUrl(rawUrl) {
  const base = new URL(rawUrl);
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && localHost)) {
    throw new Error('SUPABASE_URL 在非本机环境下必须使用 HTTPS');
  }
  const pathname = base.pathname.replace(/\/+$/, '');
  if (pathname && !/^\/(?:rest|auth)\/v1(?:\/.*)?$/.test(pathname)) {
    throw new Error(
      `SUPABASE_URL 应只填项目根（https://<ref>.supabase.co），不要带 ${JSON.stringify(pathname)} 这类路径`
    );
  }
  return base.origin;
}

function loadConfig(env = process.env) {
  const opsPath = requirePath(env, 'ADMIN_OPS_PATH');
  const supportPath = requirePath(env, 'ADMIN_SUPPORT_PATH');
  if (opsPath === supportPath) {
    throw new Error('ADMIN_OPS_PATH 与 ADMIN_SUPPORT_PATH 必须不同');
  }

  const supabaseUrl = (env.SUPABASE_URL || '').trim();
  if (!supabaseUrl) throw new Error('SUPABASE_URL 未设置');
  const origin = normalizeSupabaseUrl(supabaseUrl);

  return {
    opsPath,
    supportPath,
    host: (env.ADMIN_HOST || '127.0.0.1').trim(),
    port: Number(env.ADMIN_PORT || 8890),
    supabaseUrl: origin,
    // service_role：只留在服务端内存，永不出现在任何响应里。
    secretKey: requireSecret(env, 'SUPABASE_SECRET_KEY'),
    // anon/publishable key：RPC 调用时作为 apikey（决定 PostgREST 角色），本身是公开值。
    anonKey: (env.SUPABASE_ANON_KEY || env.SUPABASE_PUBLISHABLE_KEY || '').trim(),
    // 会话寿命默认 55 分钟，短于 Supabase access_token 的 1 小时寿命：
    // 避免"会话还在但 JWT 已过期"，也避免对写操作做危险的自动重试。
    sessionTtlMs: Number(env.ADMIN_SESSION_TTL_SEC || 3300) * 1000,
    // 运维用户浏览默认关闭：数据库层已提供带 profile_view 审计的 p3_ops_user_snapshot，
    // 但它会把 email / intro / expect 暴露给 ops（PII 范围是待决策项）。见 README。
    opsUserBrowsing: env.ADMIN_OPS_USER_BROWSING === '1',
    // 模型配置写回默认关闭（llm-layer 与 team-lead 都认可保留这个开关）。
    modelConfigWritable: env.ADMIN_MODEL_CONFIG_WRITABLE === '1',
    // 强制给 cookie 加 Secure（部署在 TLS 终止后面时打开）。
    cookieSecure: env.ADMIN_COOKIE_SECURE === '1',
    // 用量导出的行数上限（RPC 侧上限 5000）。
    exportRowLimit: Math.min(5000, Math.max(1, Number(env.ADMIN_EXPORT_ROW_LIMIT || 1000))),
  };
}

module.exports = { loadConfig, PATH_PATTERN, normalizeSupabaseUrl };
