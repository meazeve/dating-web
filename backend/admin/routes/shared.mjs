/**
 * routes/shared.mjs —— 路由层公共工具
 *
 * 这里集中三件容易写错的事，其他路由只调用，不重复实现：
 *  1. 响应：统一 JSON 响应 + 安全头 + 错误不泄露内部结构。
 *  2. 鉴权：会话校验（cookie）→ 角色校验 → CSRF/Origin 校验。
 *  3. 审计：写操作无论成功/失败/被拒都落一条审计；被拒的请求也要落「denied」。
 *
 * 红线：
 *  - 错误响应只返回错误码和中文短句，不返回堆栈、文件路径、SQL、环境变量。
 *  - 鉴权失败统一用同一句提示，不区分「用户不存在」与「口令错误」。
 *  - 本文件不读取任何密钥，也绝不把密钥放进响应。
 */

import { createHash } from 'node:crypto';
import { appendAudit, buildAuditRecord } from '../audit.mjs';
import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  verifySession,
  deriveCsrfToken,
  checkCsrfToken,
  parseCookies,
  findAccount,
} from '../auth.mjs';

/** 服务名（总览里展示） */
export const SERVICE_NAME = 'dating-admin';

/** 统一的登录失败提示：不含任何「用户名是否存在」的信息 */
export const GENERIC_LOGIN_FAILURE = '用户名或口令不正确，或账号已停用';

// ─────────────────────────────────────────────────────────────────────────────
// 响应
// ─────────────────────────────────────────────────────────────────────────────

/** 给所有响应加的安全头。CSP 不放开任何外域，所以页面也不允许引 CDN。 */
export function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
      "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
    'Cache-Control': 'no-store, max-age=0',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

/** 发 JSON。body 里不允许出现密钥，见 sanitizeForClient。 */
export function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body ?? null);
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/** 错误响应：只给错误码 + 中文短句 */
export function sendError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { ok: false, error: code, message }, extraHeaders);
}

/** 发 HTML */
export function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    ...extraHeaders,
  });
  res.end(html);
}

// ─────────────────────────────────────────────────────────────────────────────
// 请求上下文
// ─────────────────────────────────────────────────────────────────────────────

/** 取客户端 IP（只看直连，不信任 X-Forwarded-For，避免被伪造绕过限速） */
export function clientIp(req) {
  const raw = req.socket?.remoteAddress ?? 'unknown';
  // IPv4-mapped IPv6 → IPv4
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

/** 取 UA */
export function clientUa(req) {
  const ua = req.headers['user-agent'];
  return typeof ua === 'string' ? ua.slice(0, 200) : '';
}

/** 同一来源判定：Origin/Referer 的 host 必须等于 Host 头 */
export function isSameOrigin(req) {
  const host = String(req.headers.host ?? '').toLowerCase();
  if (!host) return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== '') {
    if (origin === 'null') return false;
    try {
      return new URL(origin).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  // 没 Origin 时退化看 Referer（部分老浏览器 / 同源 GET 提交）
  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer !== '') {
    try {
      return new URL(referer).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 解析会话 → 返回 { session, account } 或 null。
 * 会话有效但账号已停用/已删除时同样视为未登录（fail closed）。
 */
export function resolveSession(req, secret) {
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[SESSION_COOKIE];
  if (!raw) return null;
  const session = verifySession(raw, secret);
  if (!session) return null;
  const account = findAccount(session.sub);
  if (!account || account.status !== 'active') return null;
  if (account.role !== session.role) return null; // 角色被改过，旧会话失效
  return { session, account, csrfToken: deriveCsrfToken(secret, session) };
}

/** 会话剩余有效秒数 */
export function sessionRemainingSec(session) {
  return Math.max(0, Math.floor((session.exp - Date.now()) / 1000));
}

/** 会话总时长（前端显示用） */
export function sessionTtlSec() {
  return Math.floor(SESSION_TTL_MS / 1000);
}

// ─────────────────────────────────────────────────────────────────────────────
// 守卫（返回 true 表示已拦截并写好响应）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 要求已登录 + 指定角色。未登录 401；角色不符 403（并记 denied 审计）。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{secret: string, role: 'ops'|'support', action?: string, target?: string}} options
 * @returns {null | {session: object, account: object, csrfToken: string}}
 */
export function requireRole(req, res, { secret, role, action = 'access_denied', target = null }) {
  const ctx = resolveSession(req, secret);
  if (!ctx) {
    sendError(res, 401, 'unauthorized', '未登录或会话已过期');
    return null;
  }
  if (ctx.account.role !== role) {
    auditDenied(req, {
      action,
      actor: ctx.account.username,
      role: ctx.account.role,
      target,
      reason: `需要 ${role} 角色`,
    });
    sendError(res, 403, 'forbidden', '当前角色无权访问该接口');
    return null;
  }
  return ctx;
}

/**
 * 写操作守卫：一次性完成「登录 + 角色 + CSRF 头 + Origin/Referer」校验。
 * 缺头、头不对、跨站来源一律 403，并记 denied 审计。
 * @returns {null | {session: object, account: object, csrfToken: string}}
 */
export function requireWrite(req, res, { secret, role, action, target = null }) {
  const ctx = requireRole(req, res, { secret, role, action: `${action}`, target });
  if (!ctx) return null;
  const header = req.headers['x-admin-csrf'];
  if (!checkCsrfToken(secret, ctx.session, header)) {
    auditDenied(req, {
      action,
      actor: ctx.account.username,
      role: ctx.account.role,
      target,
      reason: '缺少或错误的 X-Admin-CSRF 头',
    });
    sendError(res, 403, 'csrf', '缺少或错误的 X-Admin-CSRF 头');
    return null;
  }
  if (!isSameOrigin(req)) {
    auditDenied(req, {
      action,
      actor: ctx.account.username,
      role: ctx.account.role,
      target,
      reason: 'Origin/Referer 不同源或缺失',
    });
    sendError(res, 403, 'csrf_origin', '请求来源校验失败');
    return null;
  }
  return ctx;
}

// ─────────────────────────────────────────────────────────────────────────────
// 审计写入
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 记录一次被拒的请求（403/401 等）。
 * 审计写失败不阻断——被拒的操作本来就没有发生。
 */
export function auditDenied(req, { action, actor, role, target, reason }) {
  appendAudit(
    buildAuditRecord({
      action,
      actor,
      role,
      target,
      result: 'denied',
      ip: clientIp(req),
      ua: clientUa(req),
      reason,
    }),
  );
}

/**
 * 记录一次成功的写操作。**审计写失败时返回 false，调用方必须中止写操作**
 * （不允许出现「改了数据但没有留痕」）。
 */
export function auditWrite(req, ctx, { action, target, before = null, after = null, result = 'success' }) {
  const { ok } = appendAudit(
    buildAuditRecord({
      action,
      actor: ctx.account.username,
      role: ctx.account.role,
      target,
      result,
      ip: clientIp(req),
      ua: clientUa(req),
      before,
      after,
    }),
  );
  return ok;
}

// ─────────────────────────────────────────────────────────────────────────────
// 请求体
// ─────────────────────────────────────────────────────────────────────────────

const MAX_BODY_BYTES = 64 * 1024;

/**
 * 读 JSON 请求体（限 64KB）。解析失败返回 null。
 */
export async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('payload_too_large');
      error.code = 'payload_too_large';
      throw error;
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 出站脱敏兜底
// ─────────────────────────────────────────────────────────────────────────────

/** 明显属于密钥的字符串特征：命中即拒绝下发 */
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /service_role/i,
  /secret_key/i,
  /\bSECRET\b/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, // JWT
];

/**
 * 出站检查：如果响应体里意外出现密钥形态的字符串，就换成通用错误。
 * 这是一道兜底闸门——正常路径不应该命中它。
 * @returns {{safe: boolean, body: unknown}}
 */
export function sanitizeForClient(body) {
  let text;
  try {
    text = JSON.stringify(body);
  } catch {
    return { safe: false, body: null };
  }
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) return { safe: false, body: null };
  }
  return { safe: true, body };
}

/** 计算一个短的稳定摘要（不泄露原文，但要能对比「变更前后是否一致」） */
export function contentDigest(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 12);
}

/** 只保留白名单字段并以固定顺序返回，防止将来不小心多返回字段 */
export function pick(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source && Object.hasOwn(source, key)) out[key] = source[key];
  }
  return out;
}

/** 供 ops 总览读取「模型配置」用的只读加载器（只读别人维护的文件，绝不写） */
let modelsConfigCache = null;
let modelsConfigTried = false;

/**
 * 动态加载 backend/config/models.config.mjs。
 * 该文件属于模型层维护者，后台只读；加载失败返回 { __error }，不抛错。
 */
export async function loadModelsConfig() {
  if (!modelsConfigTried) {
    modelsConfigTried = true;
    try {
      modelsConfigCache = await import('../../config/models.config.mjs');
    } catch (error) {
      modelsConfigCache = { __error: error?.code === 'ERR_MODULE_NOT_FOUND' ? 'module_missing' : 'module_error' };
    }
  }
  return modelsConfigCache;
}
