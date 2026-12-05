'use strict';

// 角色与权限矩阵。权限判断只发生在服务端（Node + 数据库 RPC 双重校验），
// 前端隐藏按钮只是体验，不是安全边界。
//
// 角色值与 supabase/p3_admin/001_admin.sql 的 admin_roles.role check 约束一致：
//   ops / support / super_admin
//
// ⚠️ 与最初需求的一处冲突（需要决策）：
//   需求要求"客服权限严格小于运维"。但数据库层 RPC 的角色数组是：
//     工单 RPC       -> support / super_admin（ops 无权）
//     运维 RPC       -> ops / super_admin（support 无权）
//     审计查询 RPC   -> super_admin only（ops 也无权）
//   也就是说 support 与 ops 是**不可比**的（各管一块），不是严格偏序。
//   本文件如实反映数据库层，不伪造 ops 能处理工单、不伪造 ops 能读审计。
//   要改成严格偏序，需要 db-auth 把 ops 加进工单 RPC 的角色数组。

const ROLES = ['support', 'ops', 'super_admin'];

const PERMISSIONS = {
  // 客服侧
  'ticket.read': ['support', 'super_admin'],
  'ticket.write': ['support', 'super_admin'],
  // 举报队列只读：客服可看，但不含处置权（warn/suspend/ban/dismiss 走产品 API 超管）。
  'report.read': ['support', 'super_admin'],
  // 客服写建议：只写 mvp_review_item，不碰举报状态。ops 无写建议权（各管一块）。
  'report.suggest': ['support', 'super_admin'],
  // ops 复核队列：读客服建议 + 处置状态，无处置权、无改建议权。
  'review.read': ['ops', 'super_admin'],
  // 运维侧
  'model.read': ['ops', 'super_admin'],
  'model.write': ['ops', 'super_admin'],
  'usage.read': ['ops', 'super_admin'],
  'usage.export': ['ops', 'super_admin'],
  'role.read': ['ops', 'super_admin'],
  'ban.read': ['ops', 'super_admin'],
  'ban.write': ['ops', 'super_admin'],
  // 仅超管：全量审计。
  'role.write': ['super_admin'],
  'audit.read_all': ['super_admin'],
  // ops + 超管：只能看自己发起的操作（p3_audit_query_self，函数内硬约束 actor_id = 自己的 uid）。
  'audit.read_self': ['ops', 'super_admin'],
  // 运维用户浏览：数据库层没有对应 RPC，默认关闭，见 README。
  'user.read': ['ops', 'super_admin'],
};

// 每个后台允许登录的角色。
const APP_ROLES = {
  ops: ['ops', 'super_admin'],
  support: ['support', 'super_admin'],
};

function normalizeRoles(roles) {
  const list = Array.isArray(roles) ? roles : [roles];
  const seen = new Set();
  for (const role of list) {
    if (typeof role !== 'string') continue;
    const value = role.trim().toLowerCase();
    if (ROLES.includes(value)) seen.add(value);
  }
  return [...seen];
}

// 取最高角色，仅用于展示和日志。
function highestRole(roles) {
  const set = normalizeRoles(roles);
  if (set.includes('super_admin')) return 'super_admin';
  if (set.includes('ops')) return 'ops';
  if (set.includes('support')) return 'support';
  return null;
}

function canAccessApp(app, roles) {
  const allowed = APP_ROLES[app];
  if (!allowed) return false;
  const set = normalizeRoles(roles);
  return allowed.some(role => set.includes(role));
}

function hasPermission(permission, roles) {
  const allowed = PERMISSIONS[permission];
  if (!allowed) return false;
  const set = normalizeRoles(roles);
  return allowed.some(role => set.includes(role));
}

module.exports = { ROLES, PERMISSIONS, APP_ROLES, normalizeRoles, highestRole, canAccessApp, hasPermission };
