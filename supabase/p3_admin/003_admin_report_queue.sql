-- P3 迁移：客服举报队列（只读 + 建议，不含处置权）
--
-- 背景：产品 API 的举报落在 public.mvp_report（p4_mvp），有完整的
--   listAdminReports / resolveReport（warn / suspend / ban / dismiss）+ 封禁联动 + 通知。
--   但那些接口的 roles 是 ['admin','ops']（mvp_user.role 体系），客服后台用的是
--   admin_roles.role（support / super_admin）——两套角色不可直接映射，
--   把 support 映射成产品 API 的 ops 会扩大权限面，违反最小权限。
--
-- 本迁移的做法：客服只读举报队列，通过独立的 security definer RPC 暴露
--   **最小必要字段**，函数内校验 support / super_admin，并每次调用写
--   report_queue_view 审计（沿用 001 的 append-only 审计表）。
--   客服**不能**在本 RPC 里处置举报：warn / suspend / ban / dismiss 仍由
--   产品 API 的超管/ops 执行，权力边界不变。
--
-- 幂等：create or replace function + drop trigger if exists；可重复执行。
-- 执行顺序：001 → 002 → 003 → notify pgrst, 'reload schema'。

begin;

-- 审计动作枚举补 report_queue_view（业务读取留痕，不是服务端事件）。
alter table public.admin_audit_log
  drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check check (action in (
    -- 业务变更：由 RPC 在同一事务内写
    'role_grant', 'role_revoke', 'user_ban', 'user_unban', 'profile_view', 'data_export',
    'model_config_change', 'ticket_create', 'ticket_reply', 'ticket_status_change',
    'provider_registry_change', 'report_queue_view',
    -- 服务端事件：经 p3_audit_event 追加
    'login_success', 'login_failed', 'login_denied', 'logout', 'authz_denied',
    'ops_user_list', 'ops_user_detail', 'ticket_transition_rejected'));

-- target_type 枚举补 report（举报队列查看留痕）。
alter table public.admin_audit_log
  drop constraint if exists admin_audit_log_target_type_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_target_type_check check (target_type in (
    'user', 'role', 'ban', 'ticket', 'model_config', 'llm_usage', 'export', 'app', 'endpoint',
    'provider_registry', 'report'));

-- 客服举报队列：只读，volatile（因为要写审计），不返回 email / 证据原文。
-- evidence 只存消息 ID 等引用，客服看得到有证据但不展开内容；
-- 需要看原文时按既有升级路径走超管。
create or replace function public.p3_support_report_queue(
  p_status text default null,
  p_limit int default 50
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_role text;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['support', 'super_admin']);
  v_role := private.p3_actor_role(v_uid);

  if p_status is not null
     and p_status not in ('open', 'reviewing', 'actioned', 'dismissed') then
    raise exception 'invalid report status' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id,
      'reporter_id', r.reporter_id,
      'target_user_id', r.target_user_id,
      'reason', r.reason,
      'has_detail', r.detail is not null,
      'evidence_count', jsonb_array_length(coalesce(r.evidence, '[]'::jsonb)),
      'status', r.status,
      'resolution', r.resolution,
      'resolution_action', r.resolution_action,
      'handled_by', r.handled_by,
      -- 双端同步：带出当前查看者自己那条建议的状态，客服无需切到 ops 端也能
      -- 看到建议是 pending / reviewed / dismissed / escalated 以及复核意见。
      -- 只看自己的（dedupe_key 含 uid），不暴露其他客服的建议内容。
      'suggestion_status', s.status,
      'suggested_action', s.payload ->> 'suggested_action',
      'suggestion_note', s.summary,
      'review_decision', s.decision,
      'review_decision_reason', s.decision_reason,
      'created_at', r.created_at,
      'updated_at', r.updated_at)
      order by r.created_at desc), '[]'::jsonb)
    into v_out
    from (
      select * from public.mvp_report
       where (p_status is null or status = p_status)
       order by created_at desc
       limit least(greatest(coalesce(p_limit, 50), 1), 200)
    ) r
    left join lateral (
      select status, summary, payload, decision, decision_reason
        from public.mvp_review_item
       where source = 'report'
         and source_id = r.id::text
         and dedupe_key = 'report:' || r.id::text || ':' || v_uid::text
       limit 1
    ) s on true;

  -- 每次查看都写审计：谁看了队列、什么状态过滤、看了多少条。
  perform private.p3_audit(
    v_uid, v_role, 'report_queue_view', 'report', null,
    null, jsonb_build_object('status', p_status, 'limit', p_limit, 'rows', jsonb_array_length(v_out)),
    null);

  return v_out;
end;
$$;

revoke all on function public.p3_support_report_queue(text, int) from public, anon, authenticated;
grant execute on function public.p3_support_report_queue(text, int) to authenticated, service_role;

comment on function public.p3_support_report_queue(text, int) is
  '客服举报队列（只读）：support / super_admin 可读 mvp_report 最小字段并写 report_queue_view 审计；不含 email、不含证据原文、无处置权（处置走产品 API 超管/ops）';

commit;
