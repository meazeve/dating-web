'use strict';

/**
 * 认证（Lane D）
 * ------------------------------------------------------------------
 * 契约：docs/MVP_CONTRACT.md §7.1 / §7.2
 * - 生产：Authorization: Bearer <supabase access token>，
 *   通过 Supabase Auth `GET {SUPABASE_URL}/auth/v1/user` 校验（apikey = anon key，超时 3s）。
 * - 本地调试：仅 ALLOW_DEV_AUTH=1 && NODE_ENV!=production && 来源 loopback && 合法 UUID 的
 *   `x-dev-user-id` 时接受；可选 `x-dev-role` 只用于本地 admin 测试。
 * - 校验结果按 token 哈希缓存 60 秒；401/403 不缓存。
 * - 绝不打印 token / anon key。
 *
 * 本模块不做角色授权（角色真源是 mvp_app_user.role，由 API 层读取）。
 */

const crypto = require('node:crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BEARER_RE = /^Bearer\s+(\S+)$/i;
const AUTH_FAILURE_CODES = new Set(['AUTH_REQUIRED', 'AUTH_INVALID']);
const DEV_ROLES = new Set(['user', 'ops', 'admin']);

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** 仅接受真实回环地址（socket 地址，不看可伪造的 Host 头）。 */
function isLoopbackAddress(address) {
  if (typeof address !== 'string' || !address) return false;
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  if (normalized === '::1' || normalized === 'localhost') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

/**
 * @param {object} opts
 * @param {string} [opts.supabaseUrl]
 * @param {string} [opts.anonKey]
 * @param {boolean} [opts.allowDevAuth]
 * @param {string} [opts.nodeEnv]
 * @param {Function} [opts.fetchImpl]
 * @param {object} [opts.logger]
 * @param {Function} [opts.clock]
 * @param {number} [opts.cacheTtlMs]
 * @param {number} [opts.timeoutMs]
 */
function createAuthVerifier(opts) {
  const options = opts || {};
  const supabaseUrl = typeof options.supabaseUrl === 'string' ? options.supabaseUrl.trim() : '';
  const anonKey = typeof options.anonKey === 'string' ? options.anonKey.trim() : '';
  const nodeEnv = options.nodeEnv || process.env.NODE_ENV || 'development';
  const allowDevAuth = options.allowDevAuth === true || options.allowDevAuth === '1';
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const logger = options.logger || console;
  const clock = options.clock || (() => new Date());
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : 60_000;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 3000;

  const configured = Boolean(supabaseUrl && anonKey);
  const devAuthEnabled = allowDevAuth && nodeEnv !== 'production';
  const cache = new Map();

  function authUrl() {
    const base = supabaseUrl.endsWith('/') ? supabaseUrl : supabaseUrl + '/';
    return new URL('auth/v1/user', base).toString();
  }

  function cacheGet(token) {
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= clock().getTime()) {
      cache.delete(key);
      return null;
    }
    return { key, user: hit.user };
  }

  function cachePut(key, user) {
    cache.set(key, { user, expiresAt: clock().getTime() + cacheTtlMs });
    // 简单上限，避免进程内无界增长
    if (cache.size > 5000) {
      const first = cache.keys().next().value;
      if (first !== undefined) cache.delete(first);
    }
  }

  async function verifyBearer(token) {
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const cached = cache.get(key);
    if (cached && cached.expiresAt > clock().getTime()) {
      return { ok: true, user: cached.user };
    }
    if (cached) cache.delete(key);

    let response;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      response = await fetchImpl(authUrl(), {
        method: 'GET',
        headers: { apikey: anonKey, Authorization: 'Bearer ' + token },
        signal: controller ? controller.signal : undefined
      });
    } catch {
      return { ok: false, code: 'AUTH_INVALID', message: '无法校验登录状态' };
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!response || !response.ok) {
      return { ok: false, code: 'AUTH_INVALID', message: '登录凭证无效或已过期' };
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, code: 'AUTH_INVALID', message: '登录凭证无效或已过期' };
    }
    if (!payload || typeof payload.id !== 'string' || !isUuid(payload.id)) {
      return { ok: false, code: 'AUTH_INVALID', message: '登录凭证无效或已过期' };
    }
    const roleHint = payload.app_metadata && typeof payload.app_metadata.role === 'string'
      ? payload.app_metadata.role
      : null;
    const user = {
      userId: payload.id,
      email: typeof payload.email === 'string' ? payload.email : null,
      roleHint: roleHint && DEV_ROLES.has(roleHint) ? roleHint : null
    };
    cachePut(key, user);
    return { ok: true, user: Object.assign({}, user, { via: 'bearer' }) };
  }

  return {
    get configured() {
      return configured;
    },
    get devAuthEnabled() {
      return devAuthEnabled;
    },
    /**
     * @param {{headers:object, remoteAddress?:string}} req
     * @returns {Promise<{ok:true,user:{userId,email,roleHint,via,devRole?}}|{ok:false,code,message}>}
     */
    async verify(req) {
      const headers = (req && req.headers) || {};
      const authorization = headers.authorization || headers.Authorization;
      if (typeof authorization === 'string' && authorization.trim() !== '') {
        const match = BEARER_RE.exec(authorization.trim());
        if (!match) {
          return { ok: false, code: 'AUTH_INVALID', message: 'Authorization 头格式不正确' };
        }
        if (!configured) {
          return { ok: false, code: 'AUTH_INVALID', message: '认证服务未配置' };
        }
        return verifyBearer(match[1]);
      }

      if (devAuthEnabled) {
        const devUserId = headers['x-dev-user-id'];
        if (typeof devUserId === 'string' && devUserId.trim() !== '') {
          if (!isUuid(devUserId.trim())) {
            return { ok: false, code: 'AUTH_INVALID', message: 'x-dev-user-id 必须是合法 UUID' };
          }
          if (!isLoopbackAddress(req && req.remoteAddress)) {
            // 非回环来源忽略调试头：等同于未登录
            return { ok: false, code: 'AUTH_REQUIRED', message: '需要登录' };
          }
          const rawRole = headers['x-dev-role'];
          const devRole = typeof rawRole === 'string' && DEV_ROLES.has(rawRole.trim()) ? rawRole.trim() : null;
          if (logger && typeof logger.warn === 'function') {
            logger.warn('WARN dev-auth 使用调试身份', { requestId: req && req.requestId });
          }
          return {
            ok: true,
            user: {
              userId: devUserId.trim(),
              email: null,
              roleHint: devRole,
              devRole,
              via: 'dev'
            }
          };
        }
      }

      return { ok: false, code: 'AUTH_REQUIRED', message: '需要登录' };
    }
  };
}

module.exports = {
  createAuthVerifier,
  isLoopbackAddress,
  isUuid,
  AUTH_FAILURE_CODES
};
