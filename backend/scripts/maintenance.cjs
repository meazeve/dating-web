'use strict';

/**
 * 维护任务：缓存清理 + 会话记忆整理（默认 dry-run，加 --apply 才执行）。
 * ------------------------------------------------------------------
 *   cache    删除过期的幂等缓存行（mvp_idempotency.expires_at <= now）。
 *   archive  已入池/终态的 onboarding 会话若 N 天未动（默认 60），
 *            删除其聊天消息（draft/版本/审计不动）——画像事实都已在草稿与
 *            资料版本里，消息只服务聊天 UI，属可再生的对话记忆。
 *
 * 用法（在服务器 /opt/dating 下）：
 *   node backend/scripts/maintenance.cjs                # dry-run 预览
 *   node backend/scripts/maintenance.cjs --apply        # 真正执行
 *   node backend/scripts/maintenance.cjs --apply --days=30 --limit=200
 *
 * 建议 crontab（需人工确认后再装）：
 *   17 4 * * * cd /opt/dating && node backend/scripts/maintenance.cjs --apply >> /var/log/dating-maint.log 2>&1
 */

const fs = require('node:fs');
const path = require('node:path');

function loadEnvFile(file) {
  const out = {};
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      out[m[1]] = m[2].replace(/^"|"$/g, '');
    }
  } catch (_) { /* 没有 .env 就用进程环境 */ }
  return out;
}

const env = Object.assign({}, loadEnvFile(path.join(__dirname, '..', '..', '.env')), process.env);
const BASE = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
const APPLY = process.argv.includes('--apply');
const DAYS = Number((process.argv.find(a => a.startsWith('--days=')) || '').split('=')[1]) || 60;
const LIMIT = Number((process.argv.find(a => a.startsWith('--limit=')) || '').split('=')[1]) || 500;

if (!BASE || !KEY) {
  console.error('[maint] 缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const headers = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };

async function rest(method, pathname, query = {}, extraHeaders = {}) {
  const url = new URL(BASE + pathname);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await fetch(url, { method, headers: Object.assign({}, headers, extraHeaders) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

async function purgeExpiredIdempotency() {
  const nowIso = new Date().toISOString();
  const expired = await rest('GET', '/rest/v1/mvp_idempotency', {
    select: 'scope,key,user_id,expires_at',
    expires_at: `lt.${nowIso}`,
    limit: String(LIMIT)
  });
  const count = Array.isArray(expired) ? expired.length : 0;
  console.log(`[maint] 过期幂等缓存：${count} 行（上限 ${LIMIT}）`);
  if (!APPLY || count === 0) return count;
  await rest('DELETE', '/rest/v1/mvp_idempotency', { expires_at: `lt.${nowIso}` }, { Prefer: 'return=minimal' });
  console.log(`[maint] 已删除 ${count} 行`);
  return count;
}

async function archiveStaleSessions() {
  const cutoff = new Date(Date.now() - DAYS * 86400 * 1000).toISOString();
  const sessions = await rest('GET', '/rest/v1/onboarding_session', {
    select: 'id,state,completed_at',
    state: 'eq.S5_pool_eligible',
    completed_at: `lt.${cutoff}`,
    limit: String(LIMIT)
  });
  const list = Array.isArray(sessions) ? sessions : [];
  console.log(`[maint] 可整理会话（已入池且静默 > ${DAYS} 天）：${list.length} 个`);
  if (!APPLY || list.length === 0) return list.length;
  let removed = 0;
  for (const s of list) {
    const msgs = await rest('GET', '/rest/v1/onboarding_message', {
      select: 'id',
      session_id: `eq.${s.id}`,
      limit: '1000'
    });
    const n = Array.isArray(msgs) ? msgs.length : 0;
    if (!n) continue;
    await rest('DELETE', '/rest/v1/onboarding_message', { session_id: `eq.${s.id}` }, { Prefer: 'return=minimal' });
    removed += n;
  }
  console.log(`[maint] 已清理消息 ${removed} 条（草稿/版本/审计保留）`);
  return removed;
}

(async () => {
  console.log(`[maint] mode=${APPLY ? 'apply' : 'dry-run'} days=${DAYS}`);
  try {
    const c = await purgeExpiredIdempotency();
    const m = await archiveStaleSessions();
    console.log(`[maint] done. idempotency=${c} messages=${m}`);
  } catch (error) {
    console.error('[maint] 失败：' + (error && error.message));
    process.exit(1);
  }
})();
