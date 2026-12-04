/**
 * routes/support.mjs —— 客服后台（role = support，ops 也可只读查看）
 *
 * 能力：
 *  - GET  /api/support/tickets?status=open|pending|closed   工单列表
 *  - GET  /api/support/tickets/:id                          工单详情（含回复）
 *  - POST /api/support/tickets/:id/reply                    回复（追加，不覆盖历史）
 *  - POST /api/support/tickets/:id/close                    关闭（closed 为终态）
 *  - POST /api/support/tickets                              新建工单（演示与转单用）
 *  - GET  /api/support/users/:id/summary                    用户资料摘要（只读、最小化）
 *
 * 隐私最小化（硬性）：
 *  - 用户资料摘要只返回：user_id 截断、profile_exists、profile_empty、updated_at、字段长度是否存在。
 *    **绝不返回 intro / expect 全文**，连截断标题也不返回。
 *  - 工单里的自由文本做 PII 打码（手机 / 邮箱 / 证件号）。
 *
 * 红线：
 *  - support 不能看审计、不能看账号、不能看模型配置（这些接口在 ops 路由，角色不符直接 403）。
 *  - 后台没有删除工单 / 删除用户数据的接口。
 */

import { readJson } from '../store.mjs';
import {
  listTickets,
  getTicket,
  replyTicket,
  closeTicket,
  createTicket,
  TICKET_STATUSES,
  maskPii,
} from '../tickets.mjs';
import {
  requireRole,
  requireWrite,
  auditDenied,
  auditWrite,
  sendJson,
  sendError,
  readJsonBody,
} from './shared.mjs';

/**
 * 用户资料只读来源：backend/.admin-data/profiles.snapshot.json（由受信流程生成）。
 *
 * 为什么用快照而不是直连数据库：
 *  - 后台不持有任何数据库密钥（红线），所以不可能自己去查库；
 *  - 快照由服务端受信流程用 service_role 生成，这里只读，
 *    并且**只读四个字段**：user_id / profile_empty / updated_at / public_visible。
 *
 * 快照结构：{ generatedAt, source, profiles: { "<uuid>": { profile_empty: bool, updated_at: iso, public_visible: bool } } }
 */
const PROFILES_SNAPSHOT = 'profiles.snapshot.json';

function loadProfileSnapshot() {
  const raw = readJson(PROFILES_SNAPSHOT);
  if (!raw || typeof raw !== 'object' || !raw.profiles || typeof raw.profiles !== 'object') return null;
  return raw;
}

/** UUID 形状校验，防止把用户 id 当成路径片段注入 */
function isUuidLike(value) {
  return typeof value === 'string' && /^[0-9a-zA-Z-]{6,64}$/.test(value);
}

/** user_id 截断：只露前 8 位 */
function shortUser(userId) {
  if (typeof userId !== 'string' || userId === '') return null;
  return userId.length <= 8 ? userId : `${userId.slice(0, 8)}…`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 工单
// ─────────────────────────────────────────────────────────────────────────────

/** GET /api/support/tickets */
export async function handleTickets(req, res, cfg, query) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'support', action: 'support.tickets.forbidden' });
  if (!ctx) return;
  const status = String(query.get('status') ?? '');
  if (status && !TICKET_STATUSES.includes(status)) {
    return sendError(res, 400, 'bad_status', 'status 只能是 open / pending / closed');
  }
  const result = listTickets({
    status,
    operator: ctx.account.username,
    role: ctx.account.role,
    offset: Number(query.get('offset') ?? 0),
    limit: Number(query.get('limit') ?? 50),
  });
  sendJson(res, 200, { ok: true, statuses: TICKET_STATUSES, status, ...result });
}

/** GET /api/support/tickets/:id */
export async function handleTicketDetail(req, res, cfg, id) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'support', action: 'support.tickets.forbidden' });
  if (!ctx) return;
  const ticket = getTicket(id, { operator: ctx.account.username, role: ctx.account.role });
  if (!ticket) return sendError(res, 404, 'not_found', '工单不存在');
  if (ticket.forbidden) {
    auditDenied(req, {
      action: 'support.ticket.forbidden',
      actor: ctx.account.username,
      role: ctx.account.role,
      target: `ticket:${id}`,
      reason: '工单已指派给其他客服',
    });
    return sendError(res, 403, 'forbidden', '该工单已指派给其他客服');
  }
  sendJson(res, 200, { ok: true, ticket });
}

/** POST /api/support/tickets/:id/reply  body: { content, private? } */
export async function handleTicketReply(req, res, cfg, id) {
  const ctx = requireWrite(req, res, {
    secret: cfg.secret,
    role: 'support',
    action: 'support.ticket.reply',
    target: `ticket:${id}`,
  });
  if (!ctx) return;
  const body = await readJsonBody(req).catch(() => null);
  if (!body) return sendError(res, 400, 'bad_request', '请求体必须是 JSON 对象');

  const result = replyTicket(id, { content: maskPii(body.content), private: Boolean(body.private) }, ctx.account.username);
  if (!result.ok) {
    if (result.error === 'forbidden') {
      auditDenied(req, {
        action: 'support.ticket.reply',
        actor: ctx.account.username,
        role: ctx.account.role,
        target: `ticket:${id}`,
        reason: '工单已指派给其他客服',
      });
      return sendError(res, 403, 'forbidden', '该工单已指派给其他客服');
    }
    auditWrite(req, ctx, { action: 'support.ticket.reply', target: `ticket:${id}`, result: 'failure', after: { error: result.error } });
    if (result.error === 'not_found') return sendError(res, 404, 'not_found', '工单不存在');
    if (result.error === 'ticket_closed') return sendError(res, 409, 'ticket_closed', '工单已关闭，不能回复');
    return sendError(res, 400, result.error, '回复内容不能为空');
  }
  // 审计里只记「回复了一条」，不记内容正文（内容可能含用户隐私）
  auditWrite(req, ctx, {
    action: 'support.ticket.reply',
    target: `ticket:${id}`,
    after: { status: result.ticket.status, replyCount: result.ticket.replyCount },
  });
  sendJson(res, 200, { ok: true, ticket: result.ticket });
}

/** POST /api/support/tickets/:id/close */
export async function handleTicketClose(req, res, cfg, id) {
  const ctx = requireWrite(req, res, {
    secret: cfg.secret,
    role: 'support',
    action: 'support.ticket.close',
    target: `ticket:${id}`,
  });
  if (!ctx) return;
  const result = closeTicket(id, ctx.account.username);
  if (!result.ok) {
    if (result.error === 'forbidden') {
      auditDenied(req, {
        action: 'support.ticket.close',
        actor: ctx.account.username,
        role: ctx.account.role,
        target: `ticket:${id}`,
        reason: '工单已指派给其他客服',
      });
      return sendError(res, 403, 'forbidden', '该工单已指派给其他客服');
    }
    auditWrite(req, ctx, { action: 'support.ticket.close', target: `ticket:${id}`, result: 'failure', after: { error: result.error } });
    if (result.error === 'not_found') return sendError(res, 404, 'not_found', '工单不存在');
    return sendError(res, 409, 'illegal_transition', '工单已关闭');
  }
  auditWrite(req, ctx, {
    action: 'support.ticket.close',
    target: `ticket:${id}`,
    before: result.before,
    after: { status: 'closed' },
  });
  sendJson(res, 200, { ok: true, ticket: result.ticket });
}

/** POST /api/support/tickets  body: { subject, content, userId? } */
export async function handleTicketCreate(req, res, cfg) {
  const ctx = requireWrite(req, res, { secret: cfg.secret, role: 'support', action: 'support.ticket.create', target: 'ticket:new' });
  if (!ctx) return;
  const body = await readJsonBody(req).catch(() => null);
  if (!body) return sendError(res, 400, 'bad_request', '请求体必须是 JSON 对象');
  const result = createTicket(
    { subject: body.subject, content: maskPii(body.content), userId: body.userId },
    ctx.account.username,
  );
  if (!result.ok) {
    auditWrite(req, ctx, { action: 'support.ticket.create', target: 'ticket:new', result: 'failure', after: { error: result.error } });
    return sendError(res, 400, result.error, '工单字段不合法');
  }
  auditWrite(req, ctx, {
    action: 'support.ticket.create',
    target: `ticket:${result.ticket.id}`,
    after: { status: result.ticket.status },
  });
  sendJson(res, 201, { ok: true, ticket: result.ticket });
}

// ─────────────────────────────────────────────────────────────────────────────
// 用户资料摘要（只读、最小化）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/support/users/:id/summary
 * 返回：
 *  {
 *    user_id_short, profile_exists, profile_empty, updated_at, public_visible,
 *    note: '不返回 intro / expect 全文'
 *  }
 */
export async function handleUserSummary(req, res, cfg, userId) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'support', action: 'support.users.forbidden' });
  if (!ctx) return;

  // 一次失败的查询也留痕：避免有人拿这个接口当存在性探测用
  if (!isUuidLike(userId)) {
    auditDenied(req, {
      action: 'support.users.forbidden',
      actor: ctx.account.username,
      role: ctx.account.role,
      target: 'user:invalid',
      reason: 'user_id 形状非法',
    });
    return sendError(res, 400, 'bad_user_id', 'user_id 格式不正确');
  }

  const snapshot = loadProfileSnapshot();
  if (!snapshot) {
    return sendJson(res, 200, {
      ok: true,
      available: false,
      message:
        '无数据（backend/.admin-data/profiles.snapshot.json 不存在）。后台不持有数据库密钥，资料摘要由服务端受信流程生成快照后只读展示。',
      user_id_short: shortUser(userId),
    });
  }

  const row = snapshot.profiles[userId];
  sendJson(res, 200, {
    ok: true,
    available: true,
    generatedAt: typeof snapshot.generatedAt === 'string' ? snapshot.generatedAt : null,
    user_id_short: shortUser(userId),
    profile_exists: Boolean(row),
    profile_empty: row ? Boolean(row.profile_empty) : null,
    updated_at: row && typeof row.updated_at === 'string' ? row.updated_at : null,
    public_visible: row ? Boolean(row.public_visible) : null,
    note: '隐私最小化：不返回 intro / expect 全文，也不返回聊天与对话内容',
  });
}

/** GET /api/support/metrics —— 客服台首页的小结（不涉及审计） */
export async function handleSupportOverview(req, res, cfg) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'support', action: 'support.tickets.forbidden' });
  if (!ctx) return;
  const counts = {};
  for (const status of TICKET_STATUSES) {
    counts[status] = listTickets({ status, operator: ctx.account.username, role: ctx.account.role, limit: 1 }).total;
  }
  const snapshot = loadProfileSnapshot();
  sendJson(res, 200, {
    ok: true,
    operator: ctx.account.username,
    counts,
    profileSnapshot: {
      available: Boolean(snapshot),
      generatedAt: snapshot?.generatedAt ?? null,
    },
    // 明确列出客服看不到什么，避免前端误以为「接口漏了」
    notVisible: ['审计日志', '后台账号列表', '模型配置与用量', '用户 intro / expect 全文', '其他客服的私有备注'],
  });
}
