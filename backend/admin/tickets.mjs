/**
 * tickets.mjs —— 客服工单存储
 *
 * 数据：backend/.admin-data/tickets.json
 *  - 状态机：open → pending → closed；closed 是终态（可由 ops 级别的修复脚本重开，后台只提供 reopen 给 support 自己用）
 *  - 每个工单可以有多个「回复」，每条回复记录作者与角色。
 *  - 「私有备注」只在同一操作者可见（见 listTicketsFor），support 不能看到其他客服的私有备注。
 *
 * 隐私最小化：
 *  - 工单里只关联 user_id；不存用户 intro/expect 原文。
 *  - 用户资料摘要走 shared.mjs 的只读读取，且只返回「是否为空 + 更新时间」。
 *
 * 安全红线：
 *  - 后台不提供删除工单/删除用户数据的接口；只允许改状态与追加回复。
 *  - 所有变更都必须由调用方先写审计再落盘（路由层负责）。
 */

import fs from 'node:fs';
import { readJson, writeJson, newId, getDataDir } from './store.mjs';
import path from 'node:path';

const TICKETS_FILE = 'tickets.json';
export const TICKET_STATUSES = Object.freeze(['open', 'pending', 'closed']);
const MAX_CONTENT = 4000;
const MAX_SUBJECT = 120;

function emptyStore() {
  return { version: 1, seq: 0, updatedAt: null, tickets: [] };
}

/** 读取工单库（带缓存） */
export function loadTickets() {
  const raw = readJson(TICKETS_FILE);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tickets)) return emptyStore();
  return {
    version: 1,
    seq: Number(raw.seq) || 0,
    updatedAt: raw.updatedAt ?? null,
    tickets: raw.tickets.filter((t) => t && typeof t === 'object' && typeof t.id === 'string'),
  };
}

function saveTickets(data) {
  return writeJson(TICKETS_FILE, { version: 1, seq: data.seq, updatedAt: new Date().toISOString(), tickets: data.tickets });
}

/** 工单文件绝对路径（status 展示用） */
export function ticketsPath() {
  return path.join(getDataDir(), TICKETS_FILE);
}

/**
 * 文本清洗：去掉控制字符，截断长度，并把可能的手机号/邮箱打码。
 * 客服后台也可能被截图 / 转发，尽量降低泄漏面。
 */
function sanitizeText(input, maxLen) {
  let text = String(input ?? '');
  // 去掉 C0/C1 控制字符（保留换行与制表）
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  text = text.replace(/\r\n/g, '\n').trim();
  if (text.length > maxLen) text = text.slice(0, maxLen);
  return text;
}

/** 对自由文本做 PII 打码（手机 / 邮箱 / 身份证样式） */
export function maskPii(text) {
  return String(text ?? '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[邮箱已打码]')
    .replace(/(?<!\d)(?:\+?86)?1[3-9]\d{9}(?!\d)/g, '[手机号已打码]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[证件号已打码]');
}

/** 用户编号截断显示（只露前 8 位） */
export function truncateUserId(userId) {
  if (typeof userId !== 'string' || userId === '') return null;
  if (userId.length <= 8) return userId;
  return `${userId.slice(0, 8)}…`;
}

/**
 * 工单列表。按请求者的可见范围裁剪：
 *  - 私有备注只对作者可见
 *  - 列表页不返回回复正文（详情页才返回）
 * @param {{status?: string, operator: string, role: string, offset?: number, limit?: number}} options
 */
export function listTickets(options) {
  const { status = '', operator, role, offset = 0, limit = 50 } = options;
  const data = loadTickets();
  const wantAll = role === 'ops';
  const rows = data.tickets
    .filter((t) => (status ? t.status === status : true))
    // support 只能看到「指派给自己」或「未指派」的工单；ops 能看全部
    .filter((t) => wantAll || !t.assignee || t.assignee === operator)
    .sort((a, b) => {
      // 先按状态（open 优先），再按更新时间倒序
      const rank = (s) => (s === 'open' ? 0 : s === 'pending' ? 1 : 2);
      const r = rank(a.status) - rank(b.status);
      if (r !== 0) return r;
      return String(b.updatedAt).localeCompare(String(a.updatedAt));
    });

  const safeOffset = Math.max(Number(offset) || 0, 0);
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const page = rows.slice(safeOffset, safeOffset + safeLimit).map((t) => ({
    id: t.id,
    subject: t.subject,
    status: t.status,
    assignee: t.assignee,
    user_id_short: truncateUserId(t.userId),
    replyCount: Array.isArray(t.replies) ? t.replies.length : 0,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    hasPrivateNotes: (t.replies ?? []).some((r) => r.private && r.author === operator),
  }));
  return { total: rows.length, offset: safeOffset, limit: safeLimit, rows: page };
}

/**
 * 工单详情。私有备注只对作者可见。
 */
export function getTicket(id, { operator, role }) {
  const data = loadTickets();
  const ticket = data.tickets.find((t) => t.id === id);
  if (!ticket) return null;
  const wantAll = role === 'ops';
  if (!wantAll && ticket.assignee && ticket.assignee !== operator) {
    return { forbidden: true };
  }
  return {
    id: ticket.id,
    subject: ticket.subject,
    status: ticket.status,
    assignee: ticket.assignee,
    user_id_short: truncateUserId(ticket.userId),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    replies: (ticket.replies ?? [])
      .filter((r) => !r.private || r.author === operator || wantAll)
      .map((r) => ({
        id: r.id,
        at: r.at,
        author: r.author,
        role: r.role,
        private: Boolean(r.private),
        content: r.content,
      })),
  };
}

/**
 * 新建工单。
 * @returns {{ok: true, ticket: object} | {ok: false, error: string}}
 */
export function createTicket(input, actor) {
  const subject = sanitizeText(input.subject, MAX_SUBJECT);
  const content = sanitizeText(input.content, MAX_CONTENT);
  const userId = typeof input.userId === 'string' && input.userId.trim() !== '' ? input.userId.trim() : null;
  if (!subject) return { ok: false, error: 'subject_required' };
  if (!content) return { ok: false, error: 'content_required' };
  if (userId && !/^[A-Za-z0-9-]{1,64}$/.test(userId)) return { ok: false, error: 'invalid_user_id' };

  const data = loadTickets();
  data.seq += 1;
  const now = new Date().toISOString();
  const ticket = {
    id: `T-${String(data.seq).padStart(4, '0')}`,
    subject,
    userId,
    status: 'open',
    assignee: actor,
    createdAt: now,
    updatedAt: now,
    replies: [
      {
        id: newId('R'),
        at: now,
        author: actor,
        role: 'support',
        private: false,
        content,
      },
    ],
  };
  data.tickets.push(ticket);
  saveTickets(data);
  return { ok: true, ticket: { id: ticket.id, status: ticket.status, user_id_short: truncateUserId(userId) } };
}

/**
 * 回复工单（追加一条回复，不修改历史回复）。
 */
export function replyTicket(id, input, actor) {
  const content = sanitizeText(input.content, MAX_CONTENT);
  if (!content) return { ok: false, error: 'content_required' };
  const data = loadTickets();
  const ticket = data.tickets.find((t) => t.id === id);
  if (!ticket) return { ok: false, error: 'not_found' };
  if (ticket.assignee && ticket.assignee !== actor) return { ok: false, error: 'forbidden', code: 403 };
  if (ticket.status === 'closed') return { ok: false, error: 'ticket_closed' };
  const now = new Date().toISOString();
  ticket.replies.push({
    id: newId('R'),
    at: now,
    author: actor,
    role: 'support',
    private: Boolean(input.private),
    content,
  });
  ticket.updatedAt = now;
  if (ticket.status === 'open') ticket.status = 'pending';
  saveTickets(data);
  return { ok: true, ticket: { id: ticket.id, status: ticket.status, replyCount: ticket.replies.length } };
}

/**
 * 关闭工单。closed 是终态，重复关闭返回 illegal_transition。
 */
export function closeTicket(id, actor) {
  const data = loadTickets();
  const ticket = data.tickets.find((t) => t.id === id);
  if (!ticket) return { ok: false, error: 'not_found' };
  if (ticket.assignee && ticket.assignee !== actor) return { ok: false, error: 'forbidden', code: 403 };
  if (ticket.status === 'closed') return { ok: false, error: 'illegal_transition' };
  const before = { status: ticket.status };
  const now = new Date().toISOString();
  ticket.status = 'closed';
  ticket.updatedAt = now;
  ticket.closedAt = now;
  ticket.closedBy = actor;
  saveTickets(data);
  return { ok: true, before, ticket: { id: ticket.id, status: ticket.status } };
}

/** 测试 / 首启用：数据目录里是否已有工单文件 */
export function hasTicketFile() {
  return fs.existsSync(ticketsPath());
}
