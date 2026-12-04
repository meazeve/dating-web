'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, normalizeSupabaseUrl } = require('./config.cjs');
const { loadContract } = require('./contract.cjs');

const BASE_ENV = {
  ADMIN_OPS_PATH: 'ops-0123456789abcdef',
  ADMIN_SUPPORT_PATH: 'support-0123456789abcdef',
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_SECRET_KEY: 'secret',
};

test('拒绝在没有设置隐藏路径时启动（不回退到可猜默认值）', () => {
  const env = { ...BASE_ENV };
  delete env.ADMIN_OPS_PATH;
  assert.throws(() => loadConfig(env), /ADMIN_OPS_PATH 未设置/);
});

test('拒绝过短或过于可猜的路径', () => {
  assert.throws(() => loadConfig({ ...BASE_ENV, ADMIN_OPS_PATH: 'short' }), /16-64/);
  assert.throws(() => loadConfig({ ...BASE_ENV, ADMIN_OPS_PATH: 'admin' }), /16-64|过于可猜/);
  assert.throws(() => loadConfig({ ...BASE_ENV, ADMIN_OPS_PATH: '../etc/passwd' }), /16-64/);
});

test('拒绝两个后台共用同一路径', () => {
  assert.throws(
    () => loadConfig({ ...BASE_ENV, ADMIN_SUPPORT_PATH: BASE_ENV.ADMIN_OPS_PATH }),
    /必须不同/
  );
});

test('拒绝非本机的明文 HTTP Supabase 地址', () => {
  assert.throws(() => loadConfig({ ...BASE_ENV, SUPABASE_URL: 'http://example.com' }), /HTTPS/);
});

test('SUPABASE_URL 带不带 /rest/v1/ 结果一致（统一归一成项目根）', () => {
  const bare = 'https://lmwtuduhxjsfqljlnabc.supabase.co';
  for (const variant of [
    bare,
    `${bare}/`,
    `${bare}/rest/v1`,
    `${bare}/rest/v1/`,
    `${bare}/rest/v1/rpc/p3_audit_event`,
    `${bare}/auth/v1`,
  ]) {
    assert.equal(normalizeSupabaseUrl(variant), bare, variant);
    assert.equal(loadConfig({ ...BASE_ENV, SUPABASE_URL: variant }).supabaseUrl, bare, variant);
  }
  // 本机栈同理。
  assert.equal(normalizeSupabaseUrl('http://127.0.0.1:54321/rest/v1/'), 'http://127.0.0.1:54321');
});

test('填了非 rest/auth 的项目路径时明确报错，而不是静默变成 origin', () => {
  assert.throws(
    () => loadConfig({ ...BASE_ENV, SUPABASE_URL: 'https://lmwtuduhxjsfqljlnabc.supabase.co/dashboard/project/x' }),
    /应只填项目根/
  );
});

test('缺少 service_role 密钥时拒绝启动', () => {
  const env = { ...BASE_ENV };
  delete env.SUPABASE_SECRET_KEY;
  assert.throws(() => loadConfig(env), /SUPABASE_SECRET_KEY/);
});

test('运维用户浏览与会话寿命的默认值是保守的', () => {
  const config = loadConfig(BASE_ENV);
  assert.equal(config.opsUserBrowsing, false);
  // 会话寿命必须短于 Supabase access_token 的 1 小时寿命。
  assert.ok(config.sessionTtlMs <= 3600 * 1000);
  assert.equal(loadConfig({ ...BASE_ENV, ADMIN_OPS_USER_BROWSING: '1' }).opsUserBrowsing, true);
  assert.equal(loadConfig({ ...BASE_ENV, ADMIN_EXPORT_ROW_LIMIT: '99999' }).exportRowLimit, 5000);
});

test('适配层默认值与 supabase/p3_admin/001_admin.sql 一致', () => {
  const contract = loadContract({});
  assert.equal(contract.roles.table, 'admin_roles');
  assert.equal(contract.roles.userId, 'user_id');
  assert.equal(contract.roles.role, 'role');
  assert.equal(contract.roles.revokedAt, 'revoked_at');
  assert.equal(contract.rpc.supportListTickets, 'p3_support_list_tickets');
  assert.equal(contract.rpc.supportTicketDetail, 'p3_support_ticket_detail');
  assert.equal(contract.rpc.supportReply, 'p3_support_reply');
  assert.equal(contract.rpc.listRoles, 'p3_list_roles');
  assert.equal(contract.rpc.grantRole, 'p3_grant_role');
  assert.equal(contract.rpc.revokeRole, 'p3_revoke_role');
  assert.equal(contract.rpc.banUser, 'p3_ban_user');
  assert.equal(contract.rpc.unbanUser, 'p3_unban_user');
  assert.equal(contract.rpc.listBans, 'p3_list_bans');
  assert.equal(contract.rpc.getModelConfig, 'p3_get_model_config');
  assert.equal(contract.rpc.setModelConfig, 'p3_set_model_config');
  assert.equal(contract.rpc.usageSummary, 'p3_llm_usage_summary');
  assert.equal(contract.rpc.exportUsage, 'p3_export_llm_usage');
  assert.equal(contract.rpc.auditQuery, 'p3_audit_query');
  assert.equal(contract.rpc.auditQuerySelf, 'p3_audit_query_self');
  assert.equal(contract.rpc.opsUserSnapshot, 'p3_ops_user_snapshot');
  // 事件审计 RPC 默认启用（db-auth 已提供），显式设为空字符串才关闭。
  assert.equal(contract.rpc.auditEvent, 'p3_audit_event');
  assert.equal(loadContract({ ADMIN_AUDIT_EVENT_RPC: '' }).rpc.auditEvent, null);
});

test('适配层可用环境变量覆盖，并拒绝非法名字', () => {
  assert.equal(loadContract({ ADMIN_RPC_PREFIX: 'p4_' }).rpc.listRoles, 'p4_list_roles');
  assert.equal(loadContract({ ADMIN_ROLE_TABLE: 'public.staff_roles' }).roles.table, 'public.staff_roles');
  assert.equal(loadContract({ ADMIN_AUDIT_EVENT_RPC: 'p3_audit_event' }).rpc.auditEvent, 'p3_audit_event');
  assert.throws(() => loadContract({ ADMIN_ROLE_TABLE: 'roles;drop table x' }), /不是合法的表名/);
  assert.throws(() => loadContract({ ADMIN_RPC_PREFIX: 'p3' }), /ADMIN_RPC_PREFIX/);
  assert.throws(() => loadContract({ ADMIN_AUDIT_EVENT_RPC: 'p3 audit; --' }), /不是合法的函数名/);
});
