/**
 * audit.mjs —— 操作审计（只追加、不可改）
 *
 * 规则（红线的一部分）：
 *  - 任何写操作（POST/PUT/PATCH/DELETE）无论成功、失败、被拒，都必须落一条审计。
 *  - 审计文件是 append-only JSONL：backend/.admin-data/audit.jsonl，每行一条完整 JSON。
 *    代码里**没有**删除或修改审计行的函数；对外也没有任何写审计的 HTTP 接口。
 *  - 审计里只记录摘要：动作、目标、结果、IP、UA、变更前后「摘要」，绝不记录口令、cookie、
 *    访问 token、任何密钥（service_role / SECRET / ZHIPU_API_KEY / 数据库密码 / JWT secret）。
 *  - 只有 ops 角色能读审计，support 一律 403。
 *
 * 注意：append-only 只能防止「本程序」改写。能直接登录服务器的运维仍可改文件，
 * 所以生产环境应把 audit.jsonl 同步到 WORM 对象存储 / 外部日志系统。
 */

import os from 'node:os';
import { appendJsonl, readJsonl, getDataDir } from './store.mjs';

const AUDIT_FILE = 'audit.jsonl';

/** 允许出现在审计里的动作名（白名单，防止自由文本混进敏感信息） */
export const AUDIT_ACTIONS = Object.freeze([
  'login.success',
  'login.failure',
  'login.locked',
  'login.rejected',
  'logout',
  'admin.account.enable',
  'admin.account.disable',
  'admin.account.role_change',
  'admin.account.password_rotate',
  'admin.account.forbidden',
  'audit.export',
  'support.ticket.create',
  'support.ticket.reply',
  'support.ticket.close',
  'support.ticket.reopen',
  'support.ticket.forbidden',
  'support.ticket.rejected',
  'support.incidents.forbidden',
  'support.incident.resolve',
]);

/**
 * 生成一条审计记录。字段名固定，便于运维解析。
 * @param {Object} input
 * @param {string} input.action 动作（白名单内）
 * @param {string|null} input.actor 操作者用户名
 * @param {string|null} input.role 操作者角色
 * @param {string|null} input.target 目标（如 ops:alice、ticket:T-123）
 * @param {'success'|'failure'|'denied'|'error'} input.result
 * @param {string} input.ip
 * @param {string} input.ua
 * @param {unknown} [input.before] 变更前摘要
 * @param {unknown} [input.after] 变更后摘要
 * @param {string} [input.reason] 简短原因（不含敏感数据）
 */
export function buildAuditRecord(input) {
  return {
    ts: new Date().toISOString(),
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    host: os.hostname(),
    action: String(input.action),
    actor: input.actor ?? null,
    role: input.role ?? null,
    target: input.target ?? null,
    result: input.result ?? 'success',
    ip: input.ip ?? null,
    ua: String(input.ua ?? '').slice(0, 200),
    before: input.before ?? null,
    after: input.after ?? null,
    reason: input.reason ? String(input.reason).slice(0, 200) : null,
  };
}

/**
 * 追加审计。成功返回 true；失败返回 false 并把错误交给调用方决定（默认中止写操作）。
 * @param {ReturnType<typeof buildAuditRecord>} record
 */
export function appendAudit(record) {
  try {
    appendJsonl(AUDIT_FILE, record);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

/**
 * 读取审计（新的在前），支持按动作筛选与分页。
 * @param {{action?: string, limit?: number, offset?: number}} [options]
 */
export function readAudit(options = {}) {
  const { action = '', limit = 200, offset = 0 } = options;
  const all = readJsonl(AUDIT_FILE);
  const filtered = action ? all.filter((row) => row && row.action === action) : all;
  // 文件里是时间正序，倒序输出，最新在前
  const reversed = filtered.slice().reverse();
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  return {
    total: filtered.length,
    rows: reversed.slice(safeOffset, safeOffset + safeLimit),
  };
}

/** 审计文件路径（给总览展示状态用，不要下发给前端完整服务器路径） */
export function auditFilePath() {
  return getDataDir();
}

/** 计数：日志文件里有多少行（供总览显示「审计条数」） */
export function countAudit() {
  return readJsonl(AUDIT_FILE).length;
}
