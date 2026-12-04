/**
 * auth.mjs —— 后台口令、会话与防爆破
 *
 * 安全边界（不是「隐藏 URL」，而是下面这些服务端校验）：
 *  1. 口令：scrypt 加盐哈希存储（N=16384, r=8, p=1, keylen=64），只存 salt + hash，绝不存明文。
 *  2. 会话：HMAC-SHA256 签名的 cookie（<payload>.<sig>），httpOnly + SameSite=Strict + Path=/admin。
 *     载荷里带 iat/exp/role/用户，服务端每次都校验签名与时间窗口，默认 8 小时。
 *  3. CSRF：登录成功后下发 token，写操作必须带 X-Admin-CSRF 头，且 Origin/Referer 必须同源。
 *  4. 防爆破：同一 IP + 用户名 连续 5 次失败 → 锁 15 分钟；失败提示不区分「用户不存在」和「口令错误」。
 *
 * 红线：
 *  - 绝不返回 / 记录口令明文、hash、salt 或会话签名密钥。
 *  - 本模块不做任何「以某个真实用户身份登录」的能力（禁止 impersonation）。
 */

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { readJson, writeJson } from './store.mjs';

const scryptAsync = promisify(crypto.scrypt);

/** 会话 cookie 名 */
export const SESSION_COOKIE = 'dsh_admin_sess';
/** 会话有效期：8 小时 */
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
/** cookie 作用路径：只挂在 /admin 下，主站拿不到 */
export const SESSION_PATH = '/admin';
/** 合法角色 */
export const ROLES = Object.freeze(['ops', 'support']);
/** 账号文件 */
const ACCOUNTS_FILE = 'accounts.json';
/** 访问链接 token 文件 */
const ACCESS_FILE = 'access.json';

// scrypt 参数：Node 默认 maxmem 是 32MB，N=16384,r=8 需要 128*N*r = 16MB + 少量，够用
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

// ─────────────────────────────────────────────────────────────────────────────
// 口令哈希
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 生成口令哈希记录（可写入 accounts.json）。
 * 存储格式只含算法参数、salt、hash —— 不含明文。
 * @param {string} password
 * @returns {Promise<{alg: string, N: number, r: number, p: number, keylen: number, salt: string, hash: string}>}
 */
export async function hashPassword(password) {
  ensurePasswordShape(password);
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return {
    alg: 'scrypt',
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    keylen: SCRYPT_KEYLEN,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
  };
}

/**
 * 校验口令。使用 timingSafeEqual 做常数时间比较。
 * 任何异常都返回 false（fail closed）。
 * @param {string} password
 * @param {Record<string, unknown>|null} record accounts.json 中的 pwd 字段
 * @returns {Promise<{ok: boolean, needsRehash: boolean}>}
 */
export async function verifyPassword(password, record) {
  if (!record || typeof password !== 'string' || password === '') return { ok: false, needsRehash: false };
  if (record.alg !== 'scrypt') return { ok: false, needsRehash: false };
  try {
    const salt = Buffer.from(String(record.salt ?? ''), 'hex');
    const expected = Buffer.from(String(record.hash ?? ''), 'hex');
    if (salt.length === 0 || expected.length === 0) return { ok: false, needsRehash: false };
    const actual = await scryptAsync(password, salt, expected.length, {
      N: Number(record.N) || SCRYPT_N,
      r: Number(record.r) || SCRYPT_R,
      p: Number(record.p) || SCRYPT_P,
      maxmem: 64 * 1024 * 1024,
    });
    const ok = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    // 算法参数升级后，登录成功时提示上层重算哈希
    const needsRehash =
      ok && (Number(record.N) !== SCRYPT_N || Number(record.r) !== SCRYPT_R || Number(record.p) !== SCRYPT_P);
    return { ok, needsRehash };
  } catch {
    return { ok: false, needsRehash: false };
  }
}

function ensurePasswordShape(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('口令至少 8 个字符');
  }
}

/**
 * 生成强随机口令：24 个字符，去掉容易混淆的 0/O/1/l/I。
 * 用于 seed 脚本与口令重置。
 */
export function generateStrongPassword(length = 24) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length * 2);
  let out = '';
  for (let i = 0; out.length < length; i += 1) {
    // 拒绝采样，避免取模偏差
    const byte = bytes[i % bytes.length];
    if (byte < 256 - (256 % alphabet.length)) {
      out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

/** 生成访问链接 token（URL 安全，默认 48 位随机十六进制观感更强） */
export function generateAccessToken() {
  return crypto.randomBytes(24).toString('base64url');
}

// ─────────────────────────────────────────────────────────────────────────────
// 账号
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 读取全部账号。
 * 文件结构：{ version: 1, updatedAt: ISO, accounts: [ { username, role, status, createdAt, updatedAt, pwd } ] }
 */
export function loadAccounts() {
  const raw = readJson(ACCOUNTS_FILE);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.accounts)) {
    return { version: 1, updatedAt: null, accounts: [] };
  }
  const accounts = raw.accounts
    .filter((item) => item && typeof item === 'object' && typeof item.username === 'string')
    .map((item) => ({
      username: item.username,
      role: ROLES.includes(item.role) ? item.role : 'support',
      status: item.status === 'disabled' ? 'disabled' : 'active',
      createdAt: item.createdAt ?? null,
      updatedAt: item.updatedAt ?? null,
      disabledReason: item.disabledReason ?? null,
      pwd: item.pwd && typeof item.pwd === 'object' ? item.pwd : null,
    }));
  return { version: 1, updatedAt: raw.updatedAt ?? null, accounts };
}

/** 写回账号文件（只允许内部调用；对外接口见 ops 路由） */
export function saveAccounts(data) {
  return writeJson(ACCOUNTS_FILE, { version: 1, updatedAt: new Date().toISOString(), accounts: data.accounts });
}

/**
 * 按用户名找账号。
 * 用户名不区分大小写，但存储保留原始大小写。
 */
export function findAccount(username) {
  if (typeof username !== 'string' || username.trim() === '') return null;
  const wanted = username.trim().toLowerCase();
  const { accounts } = loadAccounts();
  return accounts.find((item) => item.username.toLowerCase() === wanted) ?? null;
}

/**
 * 账号的对外视图：**绝不包含 pwd、salt、hash**。
 */
export function publicAccount(account) {
  return {
    username: account.username,
    role: account.role,
    status: account.status,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    disabledReason: account.disabledReason,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 访问链接 token
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 解析当前生效的访问 token。
 * 环境变量 ADMIN_ACCESS_TOKEN 优先；否则读 access.json；都没有返回 null（= 入口永不开放）。
 */
export function resolveAccessToken() {
  const fromEnv = process.env.ADMIN_ACCESS_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return { token: fromEnv.trim(), source: 'env' };
  }
  const raw = readJson(ACCESS_FILE);
  if (raw && typeof raw.token === 'string' && raw.token.trim() !== '') {
    return { token: raw.token.trim(), source: 'access.json' };
  }
  return null;
}

/**
 * 常数时间比较访问 token（长度不同时也走一次比较，避免明显的时间侧信道）。
 */
export function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // 仍做一次比较消耗时间，但结果固定为 false
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// ─────────────────────────────────────────────────────────────────────────────
// 会话签名
// ─────────────────────────────────────────────────────────────────────────────

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function hmac(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest();
}

/**
 * 生成会话 cookie 值。
 * @param {{secret: string, username: string, role: string, ttlMs?: number}} options
 * @returns {{cookie: string, payload: Record<string, unknown>}}
 */
export function issueSession({ secret, username, role, ttlMs = SESSION_TTL_MS }) {
  if (!ROLES.includes(role)) throw new Error(`非法角色：${role}`);
  const now = Date.now();
  const payload = {
    v: 1,
    sub: username,
    role,
    iat: now,
    exp: now + ttlMs,
    sid: crypto.randomBytes(9).toString('base64url'),
  };
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(hmac(secret, body));
  return { cookie: `${body}.${sig}`, payload };
}

/**
 * 校验会话 cookie 值。
 * @returns {null | {sub: string, role: string, iat: number, exp: number, sid: string}}
 */
export function verifySession(cookieValue, secret) {
  if (typeof cookieValue !== 'string' || cookieValue === '') return null;
  const dot = cookieValue.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  const expected = hmac(secret, body);
  let given;
  try {
    given = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || payload.v !== 1) return null;
  if (typeof payload.sub !== 'string' || !ROLES.includes(payload.role)) return null;
  if (!Number.isFinite(payload.iat) || !Number.isFinite(payload.exp)) return null;
  const now = Date.now();
  // exp 过了就失效；iat 在未来（超过 60 秒容差）说明是被篡改或跨机器时钟错乱
  if (now >= payload.exp) return null;
  if (payload.iat > now + 60_000) return null;
  return { sub: payload.sub, role: payload.role, iat: payload.iat, exp: payload.exp, sid: String(payload.sid ?? '') };
}

/**
 * 从原始 Cookie 头解析某个 cookie。
 */
export function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== 'string' || header === '') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    const value = part.slice(idx + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

/**
 * 生成 Set-Cookie 头值。
 *  - SESSION_COOKIE：httpOnly + SameSite=Strict + Path=/admin（主站 JS 读不到）
 *  - dsh_admin_csrf：**非** httpOnly + 同样的 Path + SameSite=Strict，
 *    仅供同源脚本 `admin.js` 读取后放进 X-Admin-CSRF 头；prov 签名绑定会话。
 */
export function buildSessionCookies(cookieValue, csrfCookieValue) {
  const base = [
    `${SESSION_COOKIE}=${cookieValue}`,
    `Path=${SESSION_PATH}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'HttpOnly',
    'SameSite=Strict',
  ];
  const isSecure = process.env.ADMIN_COOKIE_SECURE === '1';
  if (isSecure) base.push('Secure');
  const csrf = [
    `dsh_admin_csrf=${csrfCookieValue}`,
    `Path=${SESSION_PATH}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'SameSite=Strict',
  ];
  if (isSecure) csrf.push('Secure');
  return [base.join('; '), csrf.join('; ')];
}

/** 清除会话 cookie（登出用） */
export function clearSessionCookies() {
  return [
    `${SESSION_COOKIE}=; Path=${SESSION_PATH}; Max-Age=0; HttpOnly; SameSite=Strict`,
    `dsh_admin_csrf=; Path=${SESSION_PATH}; Max-Age=0; SameSite=Strict`,
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// CSRF
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 计算 CSRF token：HMAC(secret, `csrf:${sid}:${sub}:${exp}`)。
 * 让 CSRF token 与会话绑定，登录响应返回一次，前端存进 X-Admin-CSRF 头。
 */
export function deriveCsrfToken(secret, session) {
  return b64url(hmac(secret, `csrf:${session.sid}:${session.sub}:${session.exp}`)).slice(0, 43);
}

/** 校验 CSRF token（常数时间） */
export function checkCsrfToken(secret, session, given) {
  if (typeof given !== 'string' || given === '') return false;
  return timingSafeStringEqual(deriveCsrfToken(secret, session), given);
}

// ─────────────────────────────────────────────────────────────────────────────
// 防爆破（同一 IP + 用户名 5 次失败锁 15 分钟）
// ─────────────────────────────────────────────────────────────────────────────

export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCK_MS = 15 * 60 * 1000;
/** 失败窗口：超过 15 分钟没有新的失败，计数清零 */
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** 内存表上限，防止被人刷爆内存 */
const MAX_TRACKED_KEYS = 5000;

const failures = new Map();

function failureKey(ip, username) {
  return `${ip}|${String(username ?? '').trim().toLowerCase()}`;
}

/**
 * 当前锁定状态。
 * @returns {{locked: boolean, retryAfterSec: number, failures: number}}
 */
export function getLockState(ip, username, now = Date.now()) {
  const key = failureKey(ip, username);
  const entry = failures.get(key);
  if (!entry) return { locked: false, retryAfterSec: 0, failures: 0 };
  if (entry.lockedUntil > now) {
    return { locked: true, retryAfterSec: Math.ceil((entry.lockedUntil - now) / 1000), failures: entry.count };
  }
  if (now - entry.lastAt > FAILURE_WINDOW_MS) {
    failures.delete(key);
    return { locked: false, retryAfterSec: 0, failures: 0 };
  }
  return { locked: false, retryAfterSec: 0, failures: entry.count };
}

/**
 * 记一次失败。达到 LOGIN_MAX_FAILURES 时锁定 LOGIN_LOCK_MS。
 * @returns {{locked: boolean, retryAfterSec: number, failures: number}}
 */
export function recordLoginFailure(ip, username, now = Date.now()) {
  const key = failureKey(ip, username);
  let entry = failures.get(key);
  if (!entry || now - entry.lastAt > FAILURE_WINDOW_MS) {
    entry = { count: 0, lockedUntil: 0, lastAt: now };
  }
  entry.count += 1;
  entry.lastAt = now;
  if (entry.count >= LOGIN_MAX_FAILURES) {
    entry.lockedUntil = now + LOGIN_LOCK_MS;
  }
  failures.set(key, entry);
  if (failures.size > MAX_TRACKED_KEYS) {
    // 简单淘汰：删掉最早插入的一批
    let toDrop = failures.size - MAX_TRACKED_KEYS;
    for (const oldKey of failures.keys()) {
      failures.delete(oldKey);
      if (--toDrop <= 0) break;
    }
  }
  return getLockState(ip, username, now);
}

/** 登录成功后清空该 key 的失败计数 */
export function clearLoginFailures(ip, username) {
  failures.delete(failureKey(ip, username));
}

/** 测试用：重置全部限速状态 */
export function resetLoginFailures() {
  failures.clear();
}
