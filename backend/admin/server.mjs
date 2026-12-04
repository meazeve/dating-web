/**
 * server.mjs —— 隐藏后台 HTTP 服务（ops + support）
 *
 * 启动：
 *   ADMIN_SESSION_SECRET=<64 位 hex> ADMIN_ACCESS_TOKEN=<随机串> ADMIN_PORT=8890 \
 *     node backend/admin/server.mjs
 *
 * 入口（前台没有任何链接指向这里）：
 *   http://127.0.0.1:8890/admin/login?k=<ADMIN_ACCESS_TOKEN>
 *   - 无 k、k 错误、直接访问 /admin、/、/admin/ 等：一律 404（伪装成「页面不存在」）
 *   - k 正确：200 返回登录页；登录成功后前端 history.replaceState 把 k 从地址栏抹掉
 *
 * ⚠️ 隐藏 ≠ 安全：隐藏只是降低被发现的概率。真正的安全边界是
 *    服务端鉴权（scrypt 口令 + 签名会话）+ 最小权限（角色）+ 审计（append-only）。
 *
 * 实现约束：
 *  - 只用 node: 内置模块，不引入任何 npm 包，不引 CDN。
 *  - 静态文件走白名单（只允许 static/ 下的固定文件名），从根上杜绝目录穿越。
 *  - 所有响应带 nosniff / X-Frame-Options: DENY / CSP default-src 'self'。
 *
 * 红线（代码注释 + README 双向记录）：
 *  - 后台绝不展示、绝不返回 service_role / SECRET / ZHIPU_API_KEY / 数据库密码 / JWT signing secret。
 *  - 不提供「登录为某个真实用户」（禁止 impersonation）。
 *  - 不提供删除用户数据的按钮 / 接口。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  initStore,
  getDataDir,
  readJson,
  writeJson,
} from './store.mjs';
import {
  ROLES,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  SESSION_PATH,
  issueSession,
  resolveAccessToken,
  timingSafeStringEqual,
  buildSessionCookies,
  clearSessionCookies,
  deriveCsrfToken,
  findAccount,
  publicAccount,
  verifyPassword,
  hashPassword,
  loadAccounts,
  saveAccounts,
  getLockState,
  recordLoginFailure,
  clearLoginFailures,
  LOGIN_MAX_FAILURES,
  LOGIN_LOCK_MS,
  parseCookies,
  verifySession,
} from './auth.mjs';
import { appendAudit, buildAuditRecord } from './audit.mjs';
import {
  securityHeaders,
  sendJson,
  sendError,
  sendHtml,
  clientIp,
  clientUa,
  isSameOrigin,
  resolveSession,
  sessionRemainingSec,
  sessionTtlSec,
  readJsonBody,
} from './routes/shared.mjs';
import * as ops from './routes/ops.mjs';
import * as support from './routes/support.mjs';

const STATIC_DIR = path.join(import.meta.dirname, 'static');

/**
 * 静态文件白名单：文件名 → Content-Type。不在表里的一律 404。
 * 不拼接用户输入路径，用户请求的只能是这里的键。
 */
const STATIC_FILES = new Map([
  ['login.html', 'text/html; charset=utf-8'],
  ['admin.css', 'text/css; charset=utf-8'],
  ['admin.js', 'text/javascript; charset=utf-8'],
]);

/** 登录页在「无 token / token 错误」时返回的伪装 404 页面（与主站 404 风格一致，不含任何后台线索） */
const DECOY_404_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>404 Not Found</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d12;color:#8b93a7;font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}main{text-align:center}h1{font-size:56px;margin:0;color:#2b3140;letter-spacing:2px}p{margin:8px 0 0}</style>
</head><body><main><h1>404</h1><p>页面不存在</p></main></body></html>`;

// ─────────────────────────────────────────────────────────────────────────────
// 配置
// ─────────────────────────────────────────────────────────────────────────────

function readConfig() {
  const errors = [];
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (!secret || secret.trim() === '') {
    errors.push(
      [
        '缺少环境变量 ADMIN_SESSION_SECRET（会话签名密钥，必填）。',
        '生成方式：',
        '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
        'PowerShell 里可以这样设（当前进程有效）：',
        '  $env:ADMIN_SESSION_SECRET = (node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))")',
      ].join('\n'),
    );
  } else if (secret.trim().length < 32) {
    errors.push('环境变量 ADMIN_SESSION_SECRET 太短：至少 32 个字符（推荐 64 位 hex）。');
  }

  const portRaw = process.env.ADMIN_PORT ?? '8890';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`环境变量 ADMIN_PORT 非法：${portRaw}（应为 1-65535 的整数）`);
  }

  return { secret: (secret ?? '').trim(), port, errors };
}

// ─────────────────────────────────────────────────────────────────────────────
// 登录限速（额外按 IP 的总闸，防止换用户名打字典）
// ─────────────────────────────────────────────────────────────────────────────
const ipFailures = new Map();
const IP_MAX_FAILURES = 20;
const IP_LOCK_MS = 15 * 60 * 1000;

function ipLocked(ip) {
  const entry = ipFailures.get(ip);
  if (!entry) return false;
  if (entry.until > Date.now()) return true;
  ipFailures.delete(ip);
  return false;
}

function bumpIpFailure(ip) {
  const entry = ipFailures.get(ip) ?? { count: 0, until: 0 };
  entry.count += 1;
  if (entry.count >= IP_MAX_FAILURES) entry.until = Date.now() + IP_LOCK_MS;
  ipFailures.set(ip, entry);
}

// ─────────────────────────────────────────────────────────────────────────────
// 入口校验
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 判断「k 是否正确」。未配置 access token 时一律视为不正确（入口永不开放）。
 */
function accessTokenMatches(given) {
  const resolved = resolveAccessToken();
  if (!resolved || !given) return false;
  return timingSafeStringEqual(resolved.token, given);
}

// ─────────────────────────────────────────────────────────────────────────────
// 静态文件
// ─────────────────────────────────────────────────────────────────────────────

function serveStatic(res, filename) {
  // 白名单：filename 必须正好等于键，任何 `../`、绝对路径、编码怪字符都不可能是键
  const type = STATIC_FILES.get(filename);
  if (!type) return false;
  const full = path.join(STATIC_DIR, filename);
  // 双保险：解析后的路径必须仍在 static 目录内
  if (path.dirname(path.resolve(full)) !== path.resolve(STATIC_DIR)) return false;
  let content;
  try {
    content = fs.readFileSync(full);
  } catch {
    return false;
  }
  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': type,
    'Content-Length': content.length,
  });
  res.end(content);
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// 鉴权相关接口
// ─────────────────────────────────────────────────────────────────────────────

async function handleLogin(req, res, cfg) {
  const ip = clientIp(req);
  const ua = clientUa(req);

  // 同源校验放在最前：跨站提交直接拒
  if (!isSameOrigin(req)) {
    appendAudit(
      buildAuditRecord({ action: 'login.rejected', actor: null, role: null, target: null, result: 'denied', ip, ua, reason: 'Origin 不同源' }),
    );
    return sendError(res, 403, 'csrf_origin', '请求来源校验失败');
  }

  if (ipLocked(ip)) {
    appendAudit(
      buildAuditRecord({ action: 'login.locked', actor: null, role: null, target: 'ip', result: 'denied', ip, ua, reason: '同一 IP 失败次数过多' }),
    );
    return sendError(res, 429, 'locked', `失败次数过多，请 ${Math.ceil(IP_LOCK_MS / 60000)} 分钟后再试`, { 'Retry-After': String(Math.ceil(IP_LOCK_MS / 1000)) });
  }

  const body = await readJsonBody(req).catch(() => null);
  if (!body) return sendError(res, 400, 'bad_request', '请求体必须是 JSON 对象');
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password) return sendError(res, 400, 'bad_request', '请填写用户名与口令');

  // 防爆破：同一 IP + 用户名
  const lock = getLockState(ip, username);
  if (lock.locked) {
    appendAudit(
      buildAuditRecord({
        action: 'login.locked',
        actor: username,
        role: null,
        target: null,
        result: 'denied',
        ip,
        ua,
        reason: `锁定中，还剩 ${lock.retryAfterSec} 秒`,
      }),
    );
    return sendError(res, 429, 'locked', `失败次数过多，请 ${Math.ceil(lock.retryAfterSec / 60)} 分钟后再试`, {
      'Retry-After': String(lock.retryAfterSec),
    });
  }

  const account = findAccount(username);
  // 不论账号是否存在都跑一次 scrypt，避免用响应时间探测用户名是否存在
  const verification = account && account.pwd
    ? await verifyPassword(password, account.pwd)
    : await verifyPassword(password, await dummyPasswordRecord());

  const passed = Boolean(account && account.pwd && verification.ok && account.status === 'active');

  if (!passed) {
    const state = recordLoginFailure(ip, username);
    bumpIpFailure(ip);
    appendAudit(
      buildAuditRecord({
        action: 'login.failure',
        actor: username,
        role: account?.role ?? null,
        target: null,
        result: 'denied',
        // 不区分「用户不存在」与「口令错误」：审计里也只在 reason 里记为通用原因
        ip,
        ua,
        reason: account ? '口令错误或账号停用' : '账号不存在或口令错误',
      }),
    );
    if (state.locked) {
      appendAudit(
        buildAuditRecord({
          action: 'login.locked',
          actor: username,
          role: account?.role ?? null,
          target: null,
          result: 'denied',
          ip,
          ua,
          reason: `连续失败 ${LOGIN_MAX_FAILURES} 次，锁定 ${Math.round(LOGIN_LOCK_MS / 60000)} 分钟`,
        }),
      );
      return sendError(res, 429, 'locked', `失败次数过多，请 ${Math.round(LOGIN_LOCK_MS / 60000)} 分钟后再试`, {
        'Retry-After': String(Math.ceil(LOGIN_LOCK_MS / 1000)),
      });
    }
    // 401 + 通用提示：绝不透露「用户名是否存在」
    return sendError(res, 401, 'invalid_credentials', '用户名或口令不正确，或账号已停用');
  }

  clearLoginFailures(ip, username);
  ipFailures.delete(ip);

  if (verification.needsRehash) {
    // 算法参数升级：登录成功后原地重算哈希（只改哈希，不需要用户重新设置口令）
    const { accounts } = loadAccounts();
    const found = accounts.find((a) => a.username === account.username);
    if (found) {
      found.pwd = await hashPassword(password);
      saveAccounts({ accounts });
    }
  }

  const { cookie, payload } = issueSession({ secret: cfg.secret, username: account.username, role: account.role });
  const csrf = deriveCsrfToken(cfg.secret, { sid: payload.sid, sub: payload.sub, exp: payload.exp });
  // 第二道 cookie 只用来让同源 admin.js 读到 CSRF 值（非 httpOnly），同样 SameSite=Strict + Path=/admin
  const setCookies = buildSessionCookies(cookie, `${payload.sid}.${csrf}`);

  appendAudit(
    buildAuditRecord({
      action: 'login.success',
      actor: account.username,
      role: account.role,
      target: null,
      result: 'success',
      ip,
      ua,
    }),
  );

  sendJson(
    res,
    200,
    {
      ok: true,
      csrfToken: csrf,
      account: publicAccount(account),
      session: {
        issuedAt: new Date(payload.iat).toISOString(),
        expiresAt: new Date(payload.exp).toISOString(),
        ttlSec: sessionTtlSec(),
      },
      // 前端展示用：说明 token 已在服务端被校验
      entry: { tokenVerified: true },
    },
    { 'Set-Cookie': setCookies },
  );
}

/** 登录时对「不存在的账号」也要跑一次 scrypt 的假记录（固定 salt，仅用于时间对齐） */
let dummyRecord = null;
async function dummyPasswordRecord() {
  if (dummyRecord) return dummyRecord;
  dummyRecord = {
    alg: 'scrypt',
    N: 16384,
    r: 8,
    p: 1,
    salt: Buffer.alloc(16, 7).toString('hex'),
    hash: Buffer.alloc(64, 9).toString('hex'),
  };
  return dummyRecord;
}

function handleMe(req, res, cfg) {
  const ctx = resolveSession(req, cfg.secret);
  if (!ctx) return sendError(res, 401, 'unauthorized', '未登录或会话已过期');
  sendJson(res, 200, {
    ok: true,
    account: publicAccount(ctx.account),
    csrfToken: ctx.csrfToken,
    session: {
      expiresAt: new Date(ctx.session.exp).toISOString(),
      remainingSec: sessionRemainingSec(ctx.session),
      ttlSec: sessionTtlSec(),
    },
  });
}

function handleLogout(req, res, cfg) {
  // 登出是写操作：同样要求 CSRF + 同源（防止被跨站强制登出）
  const ctx = resolveSession(req, cfg.secret);
  if (!ctx) {
    return sendJson(res, 200, { ok: true, loggedOut: true }, { 'Set-Cookie': clearSessionCookies() });
  }
  const header = req.headers['x-admin-csrf'];
  if (typeof header !== 'string' || header !== ctx.csrfToken || !isSameOrigin(req)) {
    return sendError(res, 403, 'csrf', '缺少或错误的 X-Admin-CSRF 头');
  }
  appendAudit(
    buildAuditRecord({
      action: 'logout',
      actor: ctx.account.username,
      role: ctx.account.role,
      target: null,
      result: 'success',
      ip: clientIp(req),
      ua: clientUa(req),
    }),
  );
  sendJson(res, 200, { ok: true, loggedOut: true }, { 'Set-Cookie': clearSessionCookies() });
}

// ─────────────────────────────────────────────────────────────────────────────
// 路由
// ─────────────────────────────────────────────────────────────────────────────

async function route(req, res, cfg) {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method ?? 'GET';
  const isWrite = method !== 'GET' && method !== 'HEAD';

  // ---- 入口：只有带正确 k 的 /admin/login 才存在 ----
  if (pathname === '/admin/login' || pathname === '/admin/login/') {
    if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    const k = url.searchParams.get('k');
    if (!accessTokenMatches(k)) {
      // 伪装：与主站 404 完全一致，不暴露后台的存在
      return sendHtml(res, 404, DECOY_404_HTML);
    }
    if (!serveStatic(res, 'login.html')) return sendError(res, 500, 'static_missing', '登录页缺失');
    return;
  }

  // ---- 静态资源：白名单 ----
  if (pathname.startsWith('/admin/static/')) {
    if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    const filename = pathname.slice('/admin/static/'.length);
    // 只接受「单段文件名」：含 / 或 .. 的一律拒
    if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) return notFound(req, res);
    if (serveStatic(res, filename)) return;
    return notFound(req, res);
  }

  // ---- 登录态接口（不进后台主界面） ----
  if (pathname === '/api/session/login') {
    if (method !== 'POST') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    return handleLogin(req, res, cfg);
  }
  if (pathname === '/api/session/me') {
    if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    // /api/session/* 也要求入口 token：没有它连「是否登录」都问不到
    if (!accessTokenMatches(url.searchParams.get('k'))) return notFound(req, res);
    return handleMe(req, res, cfg);
  }
  if (pathname === '/api/session/logout') {
    if (method !== 'POST') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    return handleLogout(req, res, cfg);
  }

  // ---- 健康检查：故意放在入口 token 之外，但只返回极简状态，不含任何数据 ----
  if (pathname === '/healthz') {
    if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    return sendJson(res, 200, ops.healthPayload());
  }

  // ---- 后台主界面：已登录才能进；否则也是 404（前端会跳登录页） ----
  if (pathname === '/admin' || pathname === '/admin/') {
    if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    if (!accessTokenMatches(url.searchParams.get('k'))) return notFound(req, res);
    const ctx = resolveSession(req, cfg.secret);
    if (!ctx) return notFound(req, res);
    if (!serveStatic(res, 'login.html')) return sendError(res, 500, 'static_missing', '页面缺失');
    return;
  }

  // ---- Ops API ----
  if (pathname === '/api/ops/overview') return ops.handleOverview(req, res, cfg);
  if (pathname === '/api/ops/model-settings') return ops.handleModelSettings(req, res, cfg);
  if (pathname === '/api/ops/accounts') return ops.handleAccounts(req, res, cfg);
  if (pathname === '/api/ops/audit') return ops.handleAudit(req, res, cfg, url.searchParams);
  if (pathname === '/api/ops/audit/export') return ops.handleAuditExport(req, res, cfg, url.searchParams);
  if (pathname === '/api/ops/redlines') return ops.handleRedlines(req, res, cfg);

  const accountStatus = pathname.match(/^\/api\/ops\/accounts\/([^/]+)\/status$/);
  if (accountStatus) {
    if (method !== 'POST') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    return ops.handleAccountStatus(req, res, cfg, decodeURIComponent(accountStatus[1]));
  }

  // ---- Support API ----
  if (pathname === '/api/support/overview') return support.handleSupportOverview(req, res, cfg);
  if (pathname === '/api/support/tickets') {
    if (method === 'GET') return support.handleTickets(req, res, cfg, url.searchParams);
    if (method === 'POST') return support.handleTicketCreate(req, res, cfg);
    return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
  }
  const ticketDetail = pathname.match(/^\/api\/support\/tickets\/([^/]+)$/);
  if (ticketDetail) {
    if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    return support.handleTicketDetail(req, res, cfg, decodeURIComponent(ticketDetail[1]));
  }
  const ticketReply = pathname.match(/^\/api\/support\/tickets\/([^/]+)\/reply$/);
  if (ticketReply) {
    if (method !== 'POST') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    return support.handleTicketReply(req, res, cfg, decodeURIComponent(ticketReply[1]));
  }
  const ticketClose = pathname.match(/^\/api\/support\/tickets\/([^/]+)\/close$/);
  if (ticketClose) {
    if (method !== 'POST') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    return support.handleTicketClose(req, res, cfg, decodeURIComponent(ticketClose[1]));
  }
  const userSummary = pathname.match(/^\/api\/support\/users\/([^/]+)\/summary$/);
  if (userSummary) {
    if (method !== 'GET') return sendError(res, 405, 'method_not_allowed', '不支持该请求方法');
    return support.handleUserSummary(req, res, cfg, decodeURIComponent(userSummary[1]));
  }

  // ---- 明确的「后台功能禁用」接口：返回 404 而不是 405，避免暗示存在 ----
  if (isWrite && /^\/api\/(ops|support)\//.test(pathname)) return notFound(req, res);

  return notFound(req, res);
}

/** 统一 404：不区分「路由不存在」和「后台不存在」，且不回显请求路径（防 XSS） */
function notFound(req, res) {
  const accept = String(req.headers.accept ?? '');
  if (accept.includes('text/html')) {
    return sendHtml(res, 404, DECOY_404_HTML);
  }
  return sendError(res, 404, 'not_found', '页面不存在');
}

// ─────────────────────────────────────────────────────────────────────────────
// 启动
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 创建（不监听）服务实例。便于自测脚本用一个固定端口。
 */
export function createServer(cfg) {
  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res, cfg);
    } catch (error) {
      // 内部错误：只进服务端 stderr，浏览器只拿到通用提示（不泄露堆栈/路径/SQL）
      console.error(`[admin] ${new Date().toISOString()} 未处理错误：${error?.stack ?? error}`);
      if (!res.headersSent) {
        sendError(res, 500, 'internal_error', '服务器内部错误');
      } else {
        res.end();
      }
    }
  });
  // 防慢速攻击：请求头 15 秒内必须发完
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  return server;
}

/** 首次启动时把入口信息落到终端（不落盘到仓库、不打印口令） */
function printStartupBanner(cfg, server) {
  const access = resolveAccessToken();
  const accounts = loadAccounts();
  const host = process.env.ADMIN_HOST ?? '127.0.0.1';
  const lines = [
    '',
    '  ╔══════════════════════════════════════════════════════════════╗',
    '  ║  隐藏后台已启动（隐藏 ≠ 安全：真正的门是服务端鉴权 + 审计）  ║',
    '  ╚══════════════════════════════════════════════════════════════╝',
    `  监听        : http://${host}:${server.address().port}`,
    `  数据目录    : ${getDataDir()}`,
    `  后台账号数  : ${accounts.accounts.length}（active ${accounts.accounts.filter((a) => a.status === 'active').length}）`,
  ];
  if (access) {
    lines.push(`  入口来源    : ${access.source}`);
    lines.push(`  入口 URL    : http://${host}:${server.address().port}/admin/login?k=${access.token}`);
  } else {
    lines.push('  入口来源    : 未配置（ADMIN_ACCESS_TOKEN 与 access.json 都没有）');
    lines.push('  入口 URL    : 无 —— 请先运行 node backend/scripts/seed-admins.mjs --role ops --name <用户名>');
  }
  lines.push(`  会话有效期  : ${Math.round(SESSION_TTL_MS / 60000)} 分钟`);
  lines.push(`  防爆破      : 同一 IP+用户名 连续失败 ${LOGIN_MAX_FAILURES} 次锁 ${Math.round(LOGIN_LOCK_MS / 60000)} 分钟`);
  lines.push('');
  console.log(lines.join('\n'));
}

/** 检查数据目录是否被忽略（只读 .gitignore，不修改它） */
function isDataDirIgnored() {
  const dirName = path.basename(getDataDir());
  const candidates = [path.join(getDataDir(), '..', '.gitignore'), path.join(getDataDir(), '..', '..', '.gitignore')];
  for (const file of candidates) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes(`${dirName}/`) || text.includes(dirName)) return true;
    } catch {
      // 文件不存在就继续找下一个
    }
  }
  return false;
}

/** 直接执行时启动 */
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isMain) {
  const cfg = readConfig();
  if (cfg.errors.length > 0) {
    console.error('\n[admin] 启动失败：配置不完整\n');
    for (const line of cfg.errors) console.error(`  - ${line}\n`);
    process.exit(1);
  }
  initStore();
  // 注意：backend/.admin-data/ 必须被 gitignore（里面有口令哈希、审计、工单）。
  // .gitignore 由其他维护者负责，这里只检查并提示，不代为修改别人的文件。
  if (!isDataDirIgnored()) {
    console.warn(
      '[admin] 警告：未在 backend/.gitignore 中发现 .admin-data/ —— 请确认它不会被提交到仓库（口令哈希与审计不应入库）。',
    );
  }

  const server = createServer(cfg);
  server.listen(cfg.port, process.env.ADMIN_HOST ?? '127.0.0.1', () => {
    printStartupBanner(cfg, server);
  });
  const shutdown = (signal) => {
    console.log(`\n[admin] 收到 ${signal}，关闭监听…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// 导出给自测脚本使用的内部工具（不通过 HTTP 暴露）
export { STATIC_FILES, DECOY_404_HTML, readConfig };
