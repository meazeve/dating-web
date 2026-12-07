'use strict';

// 单测用的内存替身。只用来验证本模块自己的逻辑（鉴权、状态机、参数校验、错误映射），
// 不代表数据库层的真实行为；数据库层由 db-auth 的 supabase/p3_admin/001_admin.sql 负责。
//
// 替身模拟的是 RPC 的**对外契约**：角色数组、状态机、审计动作名都照 001_admin.sql 写，
// 这样本层的测试仍然能反映真实的权限边界。

const { NotAvailableError, RpcError } = require('./store.cjs');
const { AuthError } = require('./auth.cjs');
const { checkTransition } = require('./tickets.cjs');

const OPS_ID = '11111111-1111-4111-8111-111111111111';
const SUPER_ID = '22222222-2222-4222-8222-222222222222';
const SUPPORT_ID = '33333333-3333-4333-8333-333333333333';
const NOBODY_ID = '44444444-4444-4444-8444-444444444444';
const END_USER_ID = '55555555-5555-4555-8555-555555555555';

function makeConfig(overrides = {}) {
  return {
    opsPath: 'ops-0123456789abcdef',
    supportPath: 'support-0123456789abcdef',
    host: '127.0.0.1',
    port: 0,
    supabaseUrl: 'http://127.0.0.1:54321',
    secretKey: 'test-service-role-key-do-not-leak',
    anonKey: 'test-anon-key',
    sessionTtlMs: 3300 * 1000,
    opsUserBrowsing: false,
    modelConfigWritable: true,
    cookieSecure: false,
    exportRowLimit: 1000,
    ...overrides,
  };
}

function createFakeStore(options = {}) {
  const missing = new Set(options.missing || []);
  const state = {
    roles: [
      { user_id: OPS_ID, role: 'ops', revoked_at: null },
      { user_id: SUPER_ID, role: 'super_admin', revoked_at: null },
      { user_id: SUPPORT_ID, role: 'support', revoked_at: null },
    ],
    bans: [],
    audit: [],
    events: [],
    // 举报队列（只读）：字段与 p3_support_report_queue 的输出一致，不含 email / detail 原文。
    reports: [
      {
        id: '33333333-cccc-4ccc-8ccc-333333333333',
        reporter_id: END_USER_ID,
        target_user_id: SUPPORT_ID,
        reason: 'spam',
        has_detail: true,
        evidence_count: 0,
        status: 'open',
        resolution: null,
        resolution_action: null,
        handled_by: null,
        created_at: '2026-12-04T00:00:00.000Z',
        updated_at: '2026-12-04T00:00:00.000Z',
      },
    ],
    // 客服建议（对应 mvp_review_item，source='report'）。双端同步的唯一载体。
    reviewItems: [],
    tickets: [
      {
        id: '11111111-aaaa-4aaa-8aaa-111111111111',
        user_id: END_USER_ID,
        subject: '无法登录',
        category: 'account',
        status: 'open',
        priority: 'normal',
        assigned_to: null,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: '22222222-bbbb-4bbb-8bbb-222222222222',
        user_id: END_USER_ID,
        subject: '资料被拒',
        category: 'profile',
        status: 'closed',
        priority: 'normal',
        assigned_to: null,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    messages: [],
    modelConfig: [
      {
        id: 'cfg-1', purpose: 'extract', provider: 'zhipu', model: 'glm-4-flash',
        params: {}, is_active: true, budget_cny: null, updated_by: null,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    providers: [],
    usage: [
      {
        request_id: 'r1', user_id: END_USER_ID, purpose: 'extract', provider: 'zhipu', model: 'glm-4-flash',
        endpoint: 'chat/completions',
        prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost_cny: 0.01, priced: true,
        status: 'ok', error_kind: null, latency_ms: 120, attempts: 1, created_at: '2026-12-03T00:00:00.000Z',
      },
      {
        request_id: 'r2', user_id: END_USER_ID, purpose: 'dialogue', provider: 'zhipu', model: 'glm-4-plus',
        endpoint: 'chat/completions',
        prompt_tokens: 200, completion_tokens: 40, total_tokens: 240, cost_cny: null, priced: false,
        status: 'error', error_kind: 'rate_limited', latency_ms: 900, attempts: 3, created_at: '2026-12-03T01:00:00.000Z',
      },
    ],
  };

  function guard(component) {
    if (missing.has(component)) throw new NotAvailableError(component, 'not_found_in_db');
  }

  // 模拟 private.p3_require_role()：用调用者的 access_token 反查角色。
  function requireRole(accessToken, allowed) {
    const userId = accessToken && accessToken.startsWith('token-for-') ? accessToken.slice('token-for-'.length) : null;
    if (!userId) throw new RpcError('token_expired', 'PGRST301');
    const roles = state.roles
      .filter(row => row.user_id === userId && !row.revoked_at)
      .map(row => row.role);
    if (!roles.some(role => allowed.includes(role))) throw new RpcError('forbidden', '42501');
    return { userId, role: roles[0] || null };
  }

  function audit(actor, action, targetType, targetId, before, after, reason) {
    state.audit.push({
      id: state.audit.length + 1,
      actor_id: actor.userId,
      actor_role: actor.role,
      actor_type: 'user',
      action,
      target_type: targetType,
      target_id: targetId,
      before_state: before || null,
      after_state: after || null,
      reason: reason || null,
      created_at: new Date().toISOString(),
    });
  }

  return {
    state,
    roles: {
      async listForUser(userId) {
        guard('roles');
        return state.roles
          .filter(row => row.user_id === userId && !row.revoked_at)
          .map(row => row.role);
      },
      async list(accessToken) {
        guard('roles');
        requireRole(accessToken, ['ops', 'super_admin']);
        return state.roles.map(row => ({ ...row }));
      },
      async grant(accessToken, { userId, role, reason }) {
        guard('roles');
        const actor = requireRole(accessToken, ['super_admin']);
        if (actor.userId === userId) throw new RpcError('forbidden', '42501');
        const existing = state.roles.find(row => row.user_id === userId && row.role === role);
        if (existing) {
          existing.revoked_at = null;
        } else {
          state.roles.push({ user_id: userId, role, revoked_at: null });
        }
        audit(actor, 'role_grant', 'role', `${userId}/${role}`, null, { role }, reason);
        return { user_id: userId, role, replayed: false };
      },
      async revoke(accessToken, { userId, role, reason }) {
        guard('roles');
        const actor = requireRole(accessToken, ['super_admin']);
        if (actor.userId === userId) throw new RpcError('forbidden', '42501');
        const row = state.roles.find(item => item.user_id === userId && item.role === role && !item.revoked_at);
        if (!row) throw new RpcError('not_found', 'P0002');
        row.revoked_at = '2026-12-04T00:00:00.000Z';
        audit(actor, 'role_revoke', 'role', `${userId}/${role}`, { role }, null, reason);
        return { user_id: userId, role };
      },
    },
    // 举报队列只读：support / super_admin，ops 无权限（与数据库 RPC 一致）。
    reports: {
      async queue(accessToken, { status, limit }) {
        guard('reports');
        const actor = requireRole(accessToken, ['support', 'super_admin']);
        audit(actor, 'report_queue_view', 'report', null, null,
          { status: status || null, limit: limit || 50 }, null);
        return state.reports
          .filter(row => !status || row.status === status)
          .slice(0, limit || 50)
          .map(row => {
            // 与 003 p3_support_report_queue 对齐：只回读**当前查看者自己**的建议。
            const own = state.reviewItems.find(item =>
              item.source_id === row.id && item.dedupe_key.endsWith(':' + actor.userId));
            return {
              ...row,
              suggestion_status: own ? own.status : null,
              suggested_action: own && own.payload ? own.payload.suggested_action : null,
              suggestion_note: own ? own.summary : null,
              review_decision: own ? own.decision : null,
              review_decision_reason: own ? own.decision_reason : null,
            };
          });
      },
      async suggest(accessToken, { reportId, suggestedAction, note }) {
        guard('reports');
        const actor = requireRole(accessToken, ['support', 'super_admin']);
        const report = state.reports.find(row => row.id === reportId);
        if (!report) throw new RpcError('not_found', 'P0002');
        if (['actioned', 'dismissed'].includes(report.status)) throw new RpcError('bad_request', '23514');
        const key = `report:${reportId}:${actor.userId}`;
        let row = state.reviewItems.find(item => item.dedupe_key === key);
        const isUpdate = Boolean(row);
        if (row) {
          row.summary = note;
          row.payload = { suggested_action: suggestedAction, updated_by: actor.userId };
        } else {
          row = {
            id: `review-${state.reviewItems.length + 1}`,
            source: 'report',
            source_id: reportId,
            subject_user_id: report.target_user_id,
            severity: 'medium',
            summary: note,
            payload: { suggested_action: suggestedAction, created_by: actor.userId },
            status: 'pending',
            decision: null,
            decision_reason: null,
            dedupe_key: key,
          };
          state.reviewItems.push(row);
        }
        audit(actor, isUpdate ? 'report_suggest_update' : 'report_suggest_create', 'report',
          reportId, null, { suggested_action: suggestedAction }, null);
        return { id: row.id, report_id: reportId, suggested_action: suggestedAction,
          note: row.summary, status: row.status, audited: true };
      },
    },

    reviews: {
      async queue(accessToken, { status, limit }) {
        guard('reviews');
        const actor = requireRole(accessToken, ['ops', 'super_admin']);
        audit(actor, 'review_queue_view', 'report', null, null,
          { status: status || null, limit: limit || 50 }, null);
        return state.reviewItems
          .filter(row => !status || row.status === status)
          .slice(0, limit || 50)
          .map(row => {
            const report = state.reports.find(item => item.id === row.source_id);
            return {
              ...row,
              // 与 004 p3_ops_review_queue 的输出对齐：summary -> note。
              note: row.summary,
              suggested_action: row.payload && row.payload.suggested_action,
              reporter_id: report ? report.reporter_id : null,
              target_user_id: report ? report.target_user_id : null,
              report_status: report ? report.status : null,
              resolution_action: report ? report.resolution_action : null,
              handled_by: report ? report.handled_by : null,
            };
          });
      },
    },

    tickets: {
      async list(accessToken, { status, limit }) {
        guard('tickets');
        requireRole(accessToken, ['support', 'super_admin']);
        return state.tickets
          .filter(row => !status || row.status === status)
          .slice(0, limit || 50)
          .map(row => ({ ...row }));
      },
      async detail(accessToken, ticketId) {
        guard('tickets');
        const actor = requireRole(accessToken, ['support', 'super_admin']);
        const ticket = state.tickets.find(row => row.id === ticketId);
        if (!ticket) throw new RpcError('not_found', 'P0002');
        audit(actor, 'profile_view', 'user', ticket.user_id, null, { ticket_id: ticketId }, null);
        return {
          ticket: { ...ticket },
          messages: state.messages.filter(row => row.ticket_id === ticketId).map(row => ({ ...row })),
          // 数据库已用 private.p3_mask_email 脱敏（保留 local part 前 2 字符 + 完整域名）。
          user: {
            user_id: ticket.user_id,
            email: 're***@example.com',
            profile: { intro: '喜欢猫'.repeat(100), expect: '想找同频的人' },
          },
        };
      },
      async reply(accessToken, { ticketId, body, status, priority }) {
        guard('tickets');
        const actor = requireRole(accessToken, ['support', 'super_admin']);
        const ticket = state.tickets.find(row => row.id === ticketId);
        if (!ticket) throw new RpcError('not_found', 'P0002');
        if (ticket.status === 'closed') throw new RpcError('bad_request', '22023');
        if (status) {
          const check = checkTransition(ticket.status, status);
          if (!check.ok) throw new RpcError('bad_request', '22023');
        }
        const before = { status: ticket.status };
        state.messages.push({ ticket_id: ticketId, sender_id: actor.userId, sender_role: 'support', body });
        if (status) ticket.status = status;
        if (priority) ticket.priority = priority;
        ticket.assigned_to = actor.userId;
        audit(actor, 'ticket_reply', 'ticket', ticketId, null, null, null);
        if (before.status !== ticket.status) {
          audit(actor, 'ticket_status_change', 'ticket', ticketId, before, { status: ticket.status }, null);
        }
        return { ticket_id: ticketId, status: ticket.status, priority: ticket.priority, assigned_to: ticket.assigned_to };
      },
    },
    bans: {
      async list(accessToken) {
        guard('bans');
        requireRole(accessToken, ['ops', 'super_admin']);
        return state.bans.map(row => ({ ...row }));
      },
      async ban(accessToken, { userId, reason, expiresAt }) {
        guard('bans');
        const actor = requireRole(accessToken, ['ops', 'super_admin']);
        if (actor.userId === userId) throw new RpcError('forbidden', '42501');
        state.bans.push({ user_id: userId, reason, expires_at: expiresAt || null, revoked_at: null });
        audit(actor, 'user_ban', 'ban', userId, null, { reason }, reason);
        return { user_id: userId, banned: true };
      },
      async unban(accessToken, { userId, reason }) {
        guard('bans');
        const actor = requireRole(accessToken, ['ops', 'super_admin']);
        const row = state.bans.find(item => item.user_id === userId && !item.revoked_at);
        if (!row) throw new RpcError('not_found', 'P0002');
        row.revoked_at = '2026-12-04T00:00:00.000Z';
        audit(actor, 'user_unban', 'ban', userId, null, { reason }, reason);
        return { user_id: userId, banned: false };
      },
    },
    modelConfig: {
      async get(accessToken) {
        guard('modelConfig');
        requireRole(accessToken, ['ops', 'super_admin']);
        return state.modelConfig.map(row => ({ ...row }));
      },
      async set(accessToken, { purpose, provider, model, params, isActive, budgetCny, reason }) {
        guard('modelConfig');
        const actor = requireRole(accessToken, ['ops', 'super_admin']);
        const existing = state.modelConfig.find(
          row => row.purpose === purpose && row.provider === provider && row.model === model
        );
        const before = existing ? { ...existing } : null;
        if (existing) {
          existing.params = params;
          existing.is_active = isActive;
          existing.budget_cny = budgetCny;
          existing.updated_by = actor.userId;
        } else {
          state.modelConfig.push({
            id: `cfg-${state.modelConfig.length + 1}`,
            purpose, provider, model, params, is_active: isActive, budget_cny: budgetCny,
            updated_by: actor.userId, updated_at: new Date().toISOString(),
          });
        }
        audit(actor, 'model_config_change', 'model_config', `${purpose}/${provider}/${model}`,
          before, { params, is_active: isActive, budget_cny: budgetCny }, reason);
        return { created: !existing };
      },
    },
    providers: {
      async list(accessToken) {
        guard('providers');
        requireRole(accessToken, ['ops', 'super_admin']);
        return state.providers.map(row => ({ ...row }));
      },
      async set(accessToken, { name, baseUrl, proxy, isActive, reason }) {
        guard('providers');
        const actor = requireRole(accessToken, ['ops', 'super_admin']);
        const existing = state.providers.find(row => row.name === name);
        const before = existing ? { ...existing } : null;
        if (existing) {
          existing.base_url = baseUrl;
          existing.proxy = proxy;
          existing.is_active = isActive;
          existing.updated_by = actor.userId;
          existing.updated_at = new Date().toISOString();
        } else {
          state.providers.push({
            name, base_url: baseUrl, proxy, is_active: isActive,
            updated_by: actor.userId,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
        }
        audit(actor, 'provider_registry_change', 'provider_registry', name,
          before, { base_url: baseUrl, proxy, is_active: isActive }, reason);
        return { name, created: !existing };
      },
    },
    usage: {
      async summary(accessToken, { from, to }) {
        guard('usage');
        requireRole(accessToken, ['ops', 'super_admin']);
        const groups = new Map();
        for (const row of state.usage) {
          if (row.created_at < from || row.created_at >= to) continue;
          const key = `${row.purpose}|${row.provider}|${row.model}`;
          const entry = groups.get(key) || {
            purpose: row.purpose, provider: row.provider, model: row.model,
            calls: 0, succeeded: 0, failed: 0,
            prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_cny: 0, unpriced_calls: 0,
          };
          entry.calls += 1;
          if (row.status === 'ok') entry.succeeded += 1; else entry.failed += 1;
          entry.prompt_tokens += row.prompt_tokens;
          entry.completion_tokens += row.completion_tokens;
          entry.total_tokens += row.total_tokens;
          // cost_cny 可为 null：全 null 时归一成 0，并单独计 unpriced_calls。
          if (row.cost_cny === null || row.cost_cny === undefined) entry.unpriced_calls += 1;
          else entry.cost_cny += row.cost_cny;
          groups.set(key, entry);
        }
        return [...groups.values()];
      },
      async exportRows(accessToken, { from, to, limit }) {
        guard('usage');
        const actor = requireRole(accessToken, ['ops', 'super_admin']);
        const rows = state.usage
          .filter(row => row.created_at >= from && row.created_at < to)
          .slice(0, limit)
          .map(row => ({ ...row }));
        audit(actor, 'data_export', 'export', 'llm_usage', null, { rows: rows.length }, null);
        return rows;
      },
    },
    audit: {
      // 全量：仅 super_admin。
      async query(accessToken, { limit, action }) {
        guard('audit');
        requireRole(accessToken, ['super_admin']);
        return state.audit
          .filter(row => !action || row.action === action)
          .slice(-(limit || 100))
          .reverse();
      },
      // 只看自己：ops + super_admin，函数内硬约束 actor_id = 自己的 uid。
      async querySelf(accessToken, { limit, action }) {
        guard('audit');
        const actor = requireRole(accessToken, ['ops', 'super_admin']);
        return state.audit
          .filter(row => row.actor_id === actor.userId)
          .filter(row => !action || row.action === action)
          .slice(-(limit || 100))
          .reverse();
      },
      // 模拟 p3_audit_event：只允许服务端事件动作，且只 service_role 可调。
      // 默认启用（与 contract.cjs 的默认值一致）；传 auditEventRpc:false 模拟"未配置"。
      async recordEvent(event) {
        if (options.auditEventRpc === false) return false;
        state.events.push(event);
        return true;
      },
    },
    users: {
      async list() {
        guard('users');
        return {
          users: [{
            id: END_USER_ID,
            email: 'real.user@example.com',
            phone: '+8613800138000',
            created_at: '2026-11-01T00:00:00.000Z',
            last_sign_in_at: '2026-12-02T00:00:00.000Z',
            email_confirmed_at: '2026-11-01T00:00:00.000Z',
            user_metadata: { secret_note: 'must-not-leak' },
          }],
          total: 1,
        };
      },
      async get(id) {
        guard('users');
        if (id !== END_USER_ID) return null;
        return {
          id: END_USER_ID,
          email: 'real.user@example.com',
          phone: '+8613800138000',
          created_at: '2026-11-01T00:00:00.000Z',
          last_sign_in_at: '2026-12-02T00:00:00.000Z',
          email_confirmed_at: '2026-11-01T00:00:00.000Z',
          user_metadata: { secret_note: 'must-not-leak' },
          app_metadata: { provider: 'email' },
        };
      },
      // p3_ops_user_snapshot：ops / super_admin，数据库同事务写 profile_view 审计。
      // 返回的 email 已由数据库 private.p3_mask_email 脱敏（保留前 2 字符 + 完整域名）。
      async snapshot(accessToken, userId) {
        guard('users');
        const actor = requireRole(accessToken, ['ops', 'super_admin']);
        if (userId !== END_USER_ID) throw new RpcError('not_found', 'P0002');
        audit(actor, 'profile_view', 'user', userId, null, { via: 'p3_ops_user_snapshot' }, null);
        return {
          user_id: userId,
          email: 're***@example.com',
          profile: { intro: '喜欢猫'.repeat(100), expect: '想找同频的人' },
          banned: false,
          ban: null,
        };
      },
      // platform_id 来自产品表 mvp_app_user（service_role 只读）；替身给已知用户返回固定值。
      // 模拟真实行为：查不到的 user_id 不出现在结果里（server.cjs 补 null）。
      async platformIds(userIds) {
        guard('users');
        const out = {};
        for (const id of (Array.isArray(userIds) ? userIds : [])) {
          if (id === END_USER_ID) out[id] = 'LP-000042';
        }
        return out;
      },
      // 按平台 ID 反查 user_id；替身只认 END_USER_ID 的固定平台 ID。
      async findByPlatformId(platformId) {
        guard('users');
        const pid = String(platformId || '').trim();
        return pid === 'LP-000042' ? { user_id: END_USER_ID, platform_id: 'LP-000042' } : null;
      },
    },
  };
}

const ACCOUNTS = {
  'ops@example.com': OPS_ID,
  'super@example.com': SUPER_ID,
  'support@example.com': SUPPORT_ID,
  'nobody@example.com': NOBODY_ID,
};

// llm 层的替身：形状照 backend/llm/config.cjs#toPublicView 的白名单字段。
// 默认 validate 通过；传 reject 可模拟 llm 层拒绝某个 override。
function createFakeLlm(options = {}) {
  let registryRows = [];
  return {
    modules: { config: true, usage: true, client: true },
    setRegistry(rows) {
      registryRows = Array.isArray(rows) ? rows : [];
    },
    registrySize() {
      return registryRows.length;
    },
    async probe(name, { kind = 'models', model = null } = {}) {
      if (typeof options.probe === 'function') return options.probe(name, { kind, model });
      return kind === 'models'
        ? { ok: true, models: ['fake-model-a', 'fake-model-b'], latencyMs: 1 }
        : { ok: true, reply: 'OK', latencyMs: 1 };
    },
    snapshot(overrides) {
      if (options.unavailable) {
        return { available: false, reason: '读取模型配置失败（详见服务端日志）' };
      }
      const routes = (overrides && overrides.routes) || {};
      const defaults = {
        extract: { provider: 'zhipu', model: 'glm-4-flash-250414' },
        dialogue: { provider: 'zhipu', model: 'glm-4-air-250414' },
        reason_card: { provider: 'zhipu', model: 'glm-4-air-250414' },
        embedding: { provider: 'zhipu', model: 'embedding-3' },
      };
      const purposes = {};
      for (const purpose of Object.keys(defaults)) {
        const entry = routes[purpose] || defaults[purpose];
        purposes[purpose] = {
          provider: entry.provider,
          model: entry.model,
          source: routes[purpose] ? 'override' : 'builtin',
          priced: true,
        };
      }
      return {
        available: true,
        source: 'fake',
        defaultProvider: 'zhipu',
        providers: { zhipu: { hasApiKey: true, baseUrlConfigured: true } },
        purposes,
        timeoutMs: 8000,
        totalTimeoutMs: 8000,
        maxRetries: 2,
        budgetCny: null,
        budgetCapped: false,
        allowUnregisteredModels: false,
      };
    },
    validate(overrides) {
      if (options.reject && options.reject(overrides)) {
        return { ok: false, message: '未知模型 id：not-a-real-model' };
      }
      return { ok: true };
    },
    usageSnapshot() { return null; },
    hasUsageTracker: true,
  };
}

function createFakeAuthClient(options = {}) {
  return {
    available: options.available !== false,
    async loginWithPassword(email, password) {
      if (password !== 'correct-password') throw new AuthError('invalid_credentials');
      const id = ACCOUNTS[email];
      if (!id) throw new AuthError('invalid_credentials');
      return { accessToken: `token-for-${id}`, user: { id, email } };
    },
  };
}

module.exports = {
  makeConfig,
  createFakeStore,
  createFakeAuthClient,
  createFakeLlm,
  IDS: { OPS_ID, SUPER_ID, SUPPORT_ID, NOBODY_ID, END_USER_ID },
  TICKETS: { OPEN: '11111111-aaaa-4aaa-8aaa-111111111111', CLOSED: '22222222-bbbb-4bbb-8bbb-222222222222' },
};
