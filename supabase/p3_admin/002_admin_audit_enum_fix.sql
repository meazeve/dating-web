-- P3 补丁迁移：审计枚举补齐 provider_registry_change / provider_registry
-- 背景：2026-12-04 后加的动态 provider 注册表（llm_provider_registry）在
--   p3_set_provider_registry() 里写了审计，但 001_admin.sql 的 admin_audit_log
--   的 action / target_type check 枚举漏配这两个值。结果是该函数一调用就会被
--   表约束拒绝（23514），而静态校验器当时是单向检查、250+ 项全绿也没发现。
--
-- 本补丁只做一件事：把这两个值补进 check 枚举。幂等、可重复执行：
--   - 已执行过修复版 001 的库：drop constraint 后重建同样语义的约束，数据不动；
--   - 仍是旧版 001 的库：补上缺失值，修好 23514。
--
-- 执行顺序：001_admin.sql（修复版）→ 本补丁 → notify pgrst, 'reload schema'。
-- 云端新库可只跑 001（已含这两个值），本补丁仍然安全（重建等价约束）。
-- 本补丁不碰任何数据、不碰授权、不碰函数，只改两条 check 约束。

begin;

-- 1. action 枚举：业务变更动作加 provider_registry_change。
--    服务端事件动作保持原样，不把业务动作混进 p3_audit_event 白名单。
alter table public.admin_audit_log
  drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check check (action in (
    -- 业务变更：由 RPC 在同一事务内写
    'role_grant', 'role_revoke', 'user_ban', 'user_unban', 'profile_view', 'data_export',
    'model_config_change', 'ticket_create', 'ticket_reply', 'ticket_status_change',
    'provider_registry_change',
    -- 服务端事件：经 p3_audit_event 追加
    'login_success', 'login_failed', 'login_denied', 'logout', 'authz_denied',
    'ops_user_list', 'ops_user_detail', 'ticket_transition_rejected'));

-- 2. target_type 枚举：补 provider_registry。
alter table public.admin_audit_log
  drop constraint if exists admin_audit_log_target_type_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_target_type_check check (target_type in (
    'user', 'role', 'ban', 'ticket', 'model_config', 'llm_usage', 'export', 'app', 'endpoint',
    'provider_registry'));

commit;
