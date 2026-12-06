'use strict';

// 数据层命名适配层。
//
// 2026-12-04 更新：db-auth 的 supabase/p3_admin/001_admin.sql 已落地，实际设计与最初契约不同：
//   - 角色值是 ops / support / super_admin（不是 superadmin）
//   - 后台表对 anon / authenticated 零授权；service_role 只有 SELECT
//   - 所有读写入口是 public.p3_* RPC（security definer + 函数内角色校验 + 同事务写审计）
//   - 审计表 append-only，连 service_role 都不可 INSERT
// 所以本后台**不能**直接对表做 INSERT/UPDATE，必须走 RPC。
// 这里把 RPC 名与角色表名集中起来，全部可用环境变量覆盖。

function ident(env, name, fallback) {
  const value = (env[name] || '').trim() || fallback;
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(value)) {
    throw new Error(`${name} 不是合法的表名`);
  }
  return value;
}

function rpcPrefix(env) {
  const value = (env.ADMIN_RPC_PREFIX || 'p3_').trim();
  if (!/^[a-z_][a-z0-9_]*_$/.test(value)) throw new Error('ADMIN_RPC_PREFIX 必须形如 p3_');
  return value;
}

function loadContract(env = process.env) {
  const prefix = rpcPrefix(env);
  // 服务端事件审计 RPC（db-auth 已提供 p3_audit_event，仅 service_role 可调）。
  // 默认启用；显式设为空字符串则关闭（退回 stderr 日志）。
  const auditEvent = env.ADMIN_AUDIT_EVENT_RPC === undefined
    ? `${prefix}audit_event`
    : (env.ADMIN_AUDIT_EVENT_RPC || '').trim();
  if (auditEvent && !/^[a-z_][a-z0-9_]*$/.test(auditEvent)) {
    throw new Error('ADMIN_AUDIT_EVENT_RPC 不是合法的函数名');
  }

  return {
    rpc: {
      supportListTickets: `${prefix}support_list_tickets`,
      supportTicketDetail: `${prefix}support_ticket_detail`,
      supportReply: `${prefix}support_reply`,
      // 举报队列（只读 + 审计，support / super_admin；无处置权）。
      supportReportQueue: `${prefix}support_report_queue`,
      // 客服建议（写 mvp_review_item，support / super_admin；无处置权）。
      supportReportSuggest: `${prefix}support_report_suggest`,
      // 约会反馈队列（只读 + 审计，support / super_admin；无处置权）。
      supportFeedbackQueue: `${prefix}support_feedback_queue`,
      // 客服反馈建议（写 mvp_review_item(source=feedback)，support / super_admin；无处置权）。
      supportFeedbackSuggest: `${prefix}support_feedback_suggest`,
      // ops 复核队列（读客服建议 + 举报处置状态，ops / super_admin；无处置权）。
      opsReviewQueue: `${prefix}ops_review_queue`,
      listRoles: `${prefix}list_roles`,
      grantRole: `${prefix}grant_role`,
      revokeRole: `${prefix}revoke_role`,
      banUser: `${prefix}ban_user`,
      unbanUser: `${prefix}unban_user`,
      listBans: `${prefix}list_bans`,
      getModelConfig: `${prefix}get_model_config`,
      setModelConfig: `${prefix}set_model_config`,
      getProviderRegistry: `${prefix}get_provider_registry`,
      setProviderRegistry: `${prefix}set_provider_registry`,
      // server.cjs 内部别名：探测表/函数是否已接入（读不到就当作「无注册表」）。
      providerRegistry: `${prefix}get_provider_registry`,
      usageSummary: `${prefix}llm_usage_summary`,
      exportUsage: `${prefix}export_llm_usage`,
      auditQuery: `${prefix}audit_query`,
      // ops + super_admin，只能看自己发起的操作（函数内硬约束 actor_id = 自己的 uid）。
      auditQuerySelf: `${prefix}audit_query_self`,
      // 带 profile_view 审计的运维用户快照（ops / super_admin）。
      opsUserSnapshot: `${prefix}ops_user_snapshot`,
      auditEvent: auditEvent || null,
    },
    // 登录时确认角色用：service_role 对 admin_roles 有 SELECT。
    roles: {
      table: ident(env, 'ADMIN_ROLE_TABLE', 'admin_roles'),
      userId: env.ADMIN_ROLE_COL_USER || 'user_id',
      role: env.ADMIN_ROLE_COL_ROLE || 'role',
      revokedAt: env.ADMIN_ROLE_COL_REVOKED || 'revoked_at',
    },
  };
}

module.exports = { loadContract };
