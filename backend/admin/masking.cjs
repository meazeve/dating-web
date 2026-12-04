'use strict';

// 面向运维/客服展示时的脱敏。纯函数，便于单测。
//
// 原则：后台是"处理问题"的工具，不是"看全量 PII"的工具。
// 邮箱、手机号一律掩码；自由文本截断；不返回任何 token / metadata 原文。

function maskEmail(value) {
  if (typeof value !== 'string' || !value) return null;
  const at = value.indexOf('@');
  if (at <= 0) return '***';
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const head = local.slice(0, 1);
  const dot = domain.lastIndexOf('.');
  const domainHead = dot > 0 ? domain.slice(0, 1) : '';
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${head}***@${domainHead}***${tld}`;
}

function maskPhone(value) {
  if (typeof value !== 'string' || !value) return null;
  const digits = value.replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

function truncate(value, max = 120) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

// Supabase Auth 用户对象 -> 后台可见的最小字段集。
function maskAuthUser(user) {
  if (!user || typeof user !== 'object') return null;
  return {
    id: user.id || null,
    email: maskEmail(user.email),
    phone: maskPhone(user.phone),
    created_at: user.created_at || null,
    last_sign_in_at: user.last_sign_in_at || null,
    email_confirmed: Boolean(user.email_confirmed_at),
    banned: Boolean(user.banned_until) && new Date(user.banned_until).getTime() > Date.now(),
  };
}

// 只挑白名单字段，绝不把 user_metadata / app_metadata 整包返回。
function maskProfile(row) {
  if (!row || typeof row !== 'object') return null;
  const out = {};
  for (const key of ['intro', 'expect']) {
    if (typeof row[key] === 'string') out[key] = truncate(row[key], 200);
  }
  if (row.updated_at) out.updated_at = row.updated_at;
  return out;
}

module.exports = { maskEmail, maskPhone, truncate, maskAuthUser, maskProfile };
