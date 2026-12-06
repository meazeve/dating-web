'use strict';

// 后台数据访问层。
//
// 与 supabase/p3_admin/001_admin.sql 对齐后的两条通道：
//
// 1) **service_role**（只读）：仅用于登录时确认角色（admin_roles 有 service_role SELECT）
//    和 Supabase Auth Admin API（用户列表，默认关闭）。
//    service_role 只存在于这个闭包里，不会出现在任何响应体或响应头中。
//
// 2) **管理员本人的 access_token**（读写）：所有业务操作走 public.p3_* RPC。
//    RPC 是 security definer + 函数内 p3_require_role() 校验 + 同事务写审计，
//    因此数据库层自己就是第二道权限门，本文件不需要也不能绕过它。
//
// 表 / 列 / 函数不存在时抛 NotAvailableError，由 server.cjs 翻译成"未接入"，
// 绝不用假数据顶替。

class NotAvailableError extends Error {
  constructor(component, reason) {
    super(`${component} 未接入：${reason}`);
    this.name = 'NotAvailableError';
    this.component = component;
    this.reason = reason;
  }
}

// 数据库/PostgREST 错误 -> 对外的粗粒度错误。不把 PG 的 message / hint / details 透给浏览器。
class RpcError extends Error {
  constructor(kind, code) {
    super(`${kind} (${code})`);
    this.name = 'RpcError';
    this.kind = kind; // forbidden | bad_request | not_found | token_expired | internal
    this.code = code;
  }
}

const MISSING_CODES = new Set(['42P01', '42703', 'PGRST202', 'PGRST204', 'PGRST205']);
const CODE_KIND = {
  42501: 'forbidden',
  '22023': 'bad_request',
  P0002: 'not_found',
  PGRST301: 'token_expired',
  PGRST302: 'token_expired',
};

function createStore({ supabaseUrl, secretKey, anonKey, contract, fetchImpl = fetch }) {
  const base = new URL(supabaseUrl);
  const serviceHeaders = { apikey: secretKey, Authorization: `Bearer ${secretKey}` };

  async function readPayload(response) {
    const text = await response.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  function classify(response, payload, component) {
    const code = payload && typeof payload.code === 'string' ? payload.code : '';
    // 先看数据库错误码：P0002 也会带 HTTP 404，但它表示"对象不存在"而不是"表没接入"。
    if (MISSING_CODES.has(code)) return new NotAvailableError(component, code);
    const kind = CODE_KIND[code];
    if (kind) return new RpcError(kind, code);
    if (response.status === 404) return new NotAvailableError(component, 'http_404');
    if (response.status === 401) return new RpcError('token_expired', code || 'http_401');
    if (response.status === 403) return new RpcError('forbidden', code || 'http_403');
    if (response.status === 400) return new RpcError('bad_request', code || 'http_400');
    return new RpcError('internal', code || `http_${response.status}`);
  }

  // ---- 通道 2：RPC（用管理员本人的 JWT） ----
  async function rpc(name, params, accessToken) {
    if (!accessToken) throw new RpcError('token_expired', 'no_token');
    if (!anonKey) throw new NotAvailableError('auth', 'missing_anon_key');
    const url = new URL(`/rest/v1/rpc/${name}`, base);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params || {}),
      });
    } catch {
      throw new RpcError('internal', 'network');
    }
    const payload = await readPayload(response);
    if (!response.ok) throw classify(response, payload, name);
    return payload;
  }

  // ---- 通道 1：service_role 只读 ----
  async function serviceRpc(name, params) {
    const url = new URL(`/rest/v1/rpc/${name}`, base);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { ...serviceHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(params || {}),
      });
    } catch {
      throw new RpcError('internal', 'network');
    }
    const payload = await readPayload(response);
    if (!response.ok) throw classify(response, payload, name);
    return payload;
  }

  async function serviceGet(pathname, params = {}, component = 'table') {
    const url = new URL(pathname, base);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, value);
    }
    let response;
    try {
      response = await fetchImpl(url, { headers: serviceHeaders });
    } catch {
      throw new RpcError('internal', 'network');
    }
    const payload = await readPayload(response);
    if (!response.ok) throw classify(response, payload, component);
    return payload;
  }

  /* PostgREST 精确计数：请求 1 行 + Prefer: count=exact，从 Content-Range 读总数。
     Auth Admin 列表接口在该实例不返回 total，只能走产品表。 */
  async function countUsers() {
    const url = new URL('/rest/v1/mvp_app_user', base);
    url.searchParams.set('select', 'user_id');
    const headers = Object.assign({}, serviceHeaders, { Prefer: 'count=exact', Range: '0-0' });
    let response;
    try {
      response = await fetchImpl(url, { headers });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    const range = response.headers.get('content-range') || '';
    const m = /\/(\d+)$/.exec(range);
    return m ? Number(m[1]) : null;
  }

  return {
    // 登录时确认角色。service_role 对 admin_roles 有 SELECT 授权。
    roles: {
      async listForUser(userId) {
        const c = contract.roles;
        const rows = await serviceGet(`/rest/v1/${c.table}`, {
          select: c.role,
          [c.userId]: `eq.${userId}`,
          [c.revokedAt]: 'is.null',
        }, 'roles');
        return (rows || []).map(row => row[c.role]);
      },
      async list(accessToken) {
        return rpc(contract.rpc.listRoles, {}, accessToken);
      },
      async grant(accessToken, { userId, role, reason }) {
        return rpc(contract.rpc.grantRole, { p_user_id: userId, p_role: role, p_reason: reason }, accessToken);
      },
      async revoke(accessToken, { userId, role, reason }) {
        return rpc(contract.rpc.revokeRole, { p_user_id: userId, p_role: role, p_reason: reason }, accessToken);
      },
    },

    tickets: {
      async list(accessToken, { status, limit } = {}) {
        return rpc(contract.rpc.supportListTickets, { p_status: status || null, p_limit: limit }, accessToken);
      },
      async detail(accessToken, ticketId) {
        return rpc(contract.rpc.supportTicketDetail, { p_ticket_id: ticketId }, accessToken);
      },
      async reply(accessToken, { ticketId, body, status, priority }) {
        return rpc(contract.rpc.supportReply, {
          p_ticket_id: ticketId,
          p_body: body,
          p_new_status: status || null,
          p_priority: priority || null,
        }, accessToken);
      },
    },

    // 举报队列：只读。RPC 内校验 support / super_admin，每次调用写 report_queue_view 审计。
    // 本层不提供处置方法——warn/suspend/ban/dismiss 由产品 API 的超管/ops 执行。
    reports: {
      async queue(accessToken, { status, limit } = {}) {
        return rpc(contract.rpc.supportReportQueue, {
          p_status: status || null,
          p_limit: limit,
        }, accessToken);
      },
      // 客服写建议：只写 mvp_review_item，绝不改 mvp_report（数据库层也有守卫）。
      async suggest(accessToken, { reportId, suggestedAction, note }) {
        return rpc(contract.rpc.supportReportSuggest, {
          p_report_id: reportId,
          p_suggested_action: suggestedAction,
          p_note: note,
        }, accessToken);
      },
    },

    // 约会反馈队列：只读。RPC 内校验 support / super_admin，每次调用写 feedback_queue_view 审计。
    // 客服同样没有处置权：warn / suspend / ban 由超管执行，建议写进 ops 复核队列。
    feedback: {
      async queue(accessToken, { safety, limit } = {}) {
        return rpc(contract.rpc.supportFeedbackQueue, {
          p_safety: safety || null,
          p_limit: limit,
        }, accessToken);
      },
      async suggest(accessToken, { feedbackId, suggestedAction, note }) {
        return rpc(contract.rpc.supportFeedbackSuggest, {
          p_feedback_id: feedbackId,
          p_suggested_action: suggestedAction,
          p_note: note,
        }, accessToken);
      },
    },

    // ops 复核队列：读客服建议 + 举报处置状态，无处置权。
    reviews: {
      async queue(accessToken, { status, limit } = {}) {
        return rpc(contract.rpc.opsReviewQueue, {
          p_status: status || null,
          p_limit: limit,
        }, accessToken);
      },
    },

    bans: {
      async list(accessToken) {
        return rpc(contract.rpc.listBans, {}, accessToken);
      },
      async ban(accessToken, { userId, reason, expiresAt }) {
        return rpc(contract.rpc.banUser, {
          p_user_id: userId,
          p_reason: reason,
          p_expires_at: expiresAt || null,
        }, accessToken);
      },
      async unban(accessToken, { userId, reason }) {
        return rpc(contract.rpc.unbanUser, { p_user_id: userId, p_reason: reason }, accessToken);
      },
    },

    modelConfig: {
      async get(accessToken) {
        return rpc(contract.rpc.getModelConfig, {}, accessToken);
      },
      async set(accessToken, { purpose, provider, model, params, isActive, budgetCny, reason }) {
        return rpc(contract.rpc.setModelConfig, {
          p_purpose: purpose,
          p_provider: provider,
          p_model: model,
          p_params: params || {},
          p_is_active: isActive === undefined ? true : isActive,
          p_budget_cny: budgetCny === undefined ? null : budgetCny,
          p_reason: reason,
        }, accessToken);
      },
    },

    providers: {
      // 注册表读取（只含 name / base_url / proxy / is_active，无密钥）。
      // accessToken 可省：provider registry 是全局只读配置，不需要按用户过滤。
      async list(accessToken) {
        const rows = await rpc(contract.rpc.getProviderRegistry, {}, accessToken);
        return Array.isArray(rows) ? rows : [];
      },
      async set(accessToken, { name, baseUrl, proxy, isActive, reason }) {
        return rpc(contract.rpc.setProviderRegistry, {
          p_name: name,
          p_base_url: baseUrl === undefined ? null : baseUrl,
          p_proxy: proxy === undefined ? null : proxy,
          p_is_active: isActive === undefined ? true : isActive,
          p_reason: reason,
        }, accessToken);
      },
    },

    usage: {
      async summary(accessToken, { from, to }) {
        return rpc(contract.rpc.usageSummary, { p_from: from, p_to: to }, accessToken);
      },
      async exportRows(accessToken, { from, to, limit }) {
        return rpc(contract.rpc.exportUsage, { p_from: from, p_to: to, p_limit: limit }, accessToken);
      },
    },

    audit: {
      // 全量审计：仅 super_admin（p3_audit_query）。
      async query(accessToken, { limit, action }) {
        return rpc(contract.rpc.auditQuery, { p_limit: limit, p_action: action || null }, accessToken);
      },
      // 只看自己发起的操作：ops + super_admin（p3_audit_query_self）。
      // 签名里没有 actor 参数，函数内硬约束 actor_id = auth.uid()，无法绕过。
      async querySelf(accessToken, { limit, action }) {
        return rpc(contract.rpc.auditQuerySelf, { p_limit: limit, p_action: action || null }, accessToken);
      },
      // 服务端事件审计（db-auth 的 p3_audit_event，仅 service_role 可调）。
      // 未配置 ADMIN_AUDIT_EVENT_RPC（设为空字符串）时返回 false，由调用方退回 stderr 日志。
      async recordEvent(event) {
        if (!contract.rpc.auditEvent) return false;
        try {
          await serviceRpc(contract.rpc.auditEvent, event);
          return true;
        } catch (error) {
          if (error instanceof NotAvailableError) return false;
          throw error;
        }
      },
    },

    // Supabase Auth Admin API（GoTrue）。默认关闭，见 server.cjs 的 opsUserBrowsing。
    users: {
      async list(page = 1, perPage = 50) {
        const payload = await serviceGet('/auth/v1/admin/users', { page, per_page: perPage }, 'users');
        const users = (payload && payload.users) || [];
        let total = payload && typeof payload.total === 'number' ? payload.total : null;
        /* 该 RDS 实例的 Auth Admin 列表不带 total；改为从产品用户表取精确计数。 */
        if (total === null) total = await countUsers();
        return { users, total };
      },
      async get(id) {
        return serviceGet(`/auth/v1/admin/users/${encodeURIComponent(id)}`, {}, 'users');
      },
      // 首选通道：p3_ops_user_snapshot（ops / super_admin），数据库在同事务写 profile_view 审计。
      async snapshot(accessToken, userId) {
        return rpc(contract.rpc.opsUserSnapshot, { p_user_id: userId }, accessToken);
      },
      // platform_id 存在产品表 mvp_app_user（GoTrue 与 p3 快照 RPC 都不带它）。
      // 这里用 service_role 只读批量取，返回 { user_id: platform_id } 映射；
      // platform_id 非敏感、可公开。列/表未迁移（NotAvailableError）时优雅降级为空映射，
      // 绝不让"平台 ID 未接入"拖垮用户列表/详情/工单主流程。
      async platformIds(userIds) {
        const ids = (Array.isArray(userIds) ? userIds : []).filter(Boolean);
        if (!ids.length) return {};
        let rows;
        try {
          rows = await serviceGet('/rest/v1/mvp_app_user', {
            select: 'user_id,platform_id',
            user_id: `in.(${ids.join(',')})`,
          }, 'mvp_app_user');
        } catch (error) {
          if (error instanceof NotAvailableError) return {};
          throw error;
        }
        const out = {};
        for (const row of Array.isArray(rows) ? rows : []) {
          if (row && row.user_id) out[row.user_id] = row.platform_id || null;
        }
        return out;
      },
      // 按平台 ID（LP-######）反查 user_id：运维「按平台 ID 搜索用户」用。
      // platform_id 全局唯一，最多一条；列/表未迁移或未命中时返回 null（不抛错）。
      async findByPlatformId(platformId) {
        const pid = String(platformId || '').trim();
        if (!pid) return null;
        let rows;
        try {
          rows = await serviceGet('/rest/v1/mvp_app_user', {
            select: 'user_id,platform_id',
            platform_id: `eq.${pid}`,
            limit: 1,
          }, 'mvp_app_user');
        } catch (error) {
          if (error instanceof NotAvailableError) return null;
          throw error;
        }
        const row = Array.isArray(rows) ? rows[0] : null;
        return row && row.user_id ? { user_id: row.user_id, platform_id: row.platform_id || null } : null;
      },
    },
  };
}

module.exports = { createStore, NotAvailableError, RpcError };
