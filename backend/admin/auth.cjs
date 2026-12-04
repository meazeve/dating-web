'use strict';

const crypto = require('node:crypto');

// 登录：复用 Supabase Auth 的邮箱密码授权，拿到 access_token。
// access_token 只存在服务端会话里，绝不下发给浏览器（浏览器只有 HttpOnly cookie）。

class AuthError extends Error {
  constructor(code) {
    super(code);
    this.name = 'AuthError';
    this.code = code;
  }
}

function createAuthClient({ supabaseUrl, anonKey, fetchImpl = fetch }) {
  const base = new URL(supabaseUrl);
  return {
    get available() {
      return Boolean(anonKey);
    },
    async loginWithPassword(email, password) {
      if (!anonKey) throw new AuthError('auth_not_configured');
      const url = new URL('/auth/v1/token', base);
      url.searchParams.set('grant_type', 'password');
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { apikey: anonKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
      } catch {
        throw new AuthError('auth_unreachable');
      }
      if (!response.ok) throw new AuthError('invalid_credentials');
      const payload = await response.json().catch(() => null);
      if (!payload || !payload.access_token || !payload.user || !payload.user.id) {
        throw new AuthError('invalid_credentials');
      }
      return {
        accessToken: payload.access_token,
        user: { id: payload.user.id, email: payload.user.email || null },
      };
    },
  };
}

// 内存会话表。进程重启即全部失效（对后台来说这是期望行为）。
function createSessionStore({ ttlMs, roleRefreshMs = 30000, now = () => Date.now() }) {
  const sessions = new Map();

  function purge() {
    const current = now();
    for (const [token, session] of sessions) {
      if (session.expiresAt <= current) sessions.delete(token);
    }
  }

  return {
    create({ userId, email, accessToken, roles }) {
      purge();
      const token = crypto.randomBytes(32).toString('base64url');
      const session = {
        token,
        csrf: crypto.randomBytes(24).toString('base64url'),
        userId,
        email,
        accessToken,
        roles,
        rolesFetchedAt: now(),
        expiresAt: now() + ttlMs,
      };
      sessions.set(token, session);
      return session;
    },
    get(token) {
      if (typeof token !== 'string' || !token) return null;
      const session = sessions.get(token);
      if (!session) return null;
      if (session.expiresAt <= now()) {
        sessions.delete(token);
        return null;
      }
      return session;
    },
    rolesStale(session) {
      return now() - session.rolesFetchedAt >= roleRefreshMs;
    },
    markRolesRefreshed(session, roles) {
      session.roles = roles;
      session.rolesFetchedAt = now();
    },
    destroy(token) {
      sessions.delete(token);
    },
    size() {
      purge();
      return sessions.size;
    },
  };
}

// ---- cookie 工具 ----

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

function serializeCookie(name, value, { path = '/', maxAgeSec, httpOnly = true, secure = false, sameSite = 'Strict' } = {}) {
  const parts = [`${name}=${value}`, `Path=${path}`, `SameSite=${sameSite}`];
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  if (typeof maxAgeSec === 'number') parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  return parts.join('; ');
}

// ---- 登录限流（防暴力猜密码） ----

function createLoginLimiter({ windowMs = 10 * 60 * 1000, maxFailures = 8, now = () => Date.now() } = {}) {
  const buckets = new Map();
  return {
    isBlocked(key) {
      const bucket = buckets.get(key);
      if (!bucket) return false;
      if (now() - bucket.start >= windowMs) {
        buckets.delete(key);
        return false;
      }
      return bucket.failures >= maxFailures;
    },
    recordFailure(key) {
      const bucket = buckets.get(key);
      if (!bucket || now() - bucket.start >= windowMs) {
        buckets.set(key, { start: now(), failures: 1 });
        return;
      }
      bucket.failures += 1;
    },
    reset(key) {
      buckets.delete(key);
    },
  };
}

module.exports = {
  createAuthClient,
  createSessionStore,
  createLoginLimiter,
  parseCookies,
  serializeCookie,
  AuthError,
};
