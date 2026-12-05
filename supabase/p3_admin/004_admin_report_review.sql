-- P3 迁移：举报复核闭环（客服建议 + 双端同步 + 超管处置留痕）
-- ------------------------------------------------------------------
-- 背景：003 只解决了"客服能看举报"，但用户裁定不能接受割裂——客服必须能
--   在同一个后台写处理意见，且 ops 端能看到、超管处置后客服端能看到结果。
--
-- 设计原则（关键）：**不引入第二份事实**。
--   - 举报状态与处置结果仍只存在 public.mvp_report（产品 API 是唯一写入方）；
--   - 客服建议写进已有的 public.mvp_review_item（source='report'），
--     靠 (source, source_id, dedupe_key) 关联举报，不复制举报字段；
--   - 两个后台读的都是这两张原表，所以"同步"不是定时搬运，而是同一份数据
--     的两个视角——天然一致，不存在覆盖冲突。
--
-- 权限边界（与用户 2026-12-04 裁定一致）：
--   - support / super_admin：可写建议、可读举报与建议状态；**无处置权**；
--   - ops / super_admin：可读复核队列（看建议）；**无处置权**；
--   - warn / suspend / ban / dismiss 仍只由产品 API 的 admin/ops 执行，
--     本迁移不新增任何能改 mvp_report.status 的函数。
--   注意：super_admin 是跨端角色，它能看建议也能登录 ops 后台，但执行封禁
--   仍必须走产品 API（那里有 mvp_user.role 二次校验 + 封禁联动 + 通知）。
--
-- 幂等：create or replace function + 约束重建，可重复执行。
-- 执行顺序：001 → 002 → 003 → 004 → notify pgrst, 'reload schema'。

begin;

-- 前置依赖守卫：003 队列与 004 建议都读写 p4_mvp/005 建的 mvp_review_item。
-- 缺它时不静默降级为空数组（那会让双端同步假装成功），而是直接失败并点名迁移。
do $$
begin
  if to_regclass('public.mvp_review_item') is null then
    raise exception 'P3 004 需要 p4_mvp/005_review_item.sql 先执行（mvp_review_item 缺失）';
  end if;
  if to_regclass('public.mvp_report') is null then
    raise exception 'P3 004 需要 p4_mvp/001_mvp.sql 先执行（mvp_report 缺失）';
  end if;
end $$;

-- 审计动作枚举补两个"读取/建议"事件（都不是处置）。
alter table public.admin_audit_log
  drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check check (action in (
    'role_grant', 'role_revoke', 'user_ban', 'user_unban', 'profile_view', 'data_export',
    'model_config_change', 'ticket_create', 'ticket_reply', 'ticket_status_change',
    'provider_registry_change', 'report_queue_view',
    'report_suggest_create', 'report_suggest_update', 'review_queue_view',
    'login_success', 'login_failed', 'login_denied', 'logout', 'authz_denied',
    'ops_user_list', 'ops_user_detail', 'ticket_transition_rejected'));

-- target_type 复用 'report'（举报与建议共用，不新增枚举值）。

-- 客服提交/更新建议。dedupe_key 固定为 'report:<report_id>:<support_uid>'
-- 是幂等与所有权的关键：同一个客服对同一条举报只有一条建议，重复提交是更新
-- 而不是插新行；不同客服的建议各自独立，ops 能看到多方意见。
create or replace function public.p3_support_report_suggest(
  p_report_id uuid,
  p_suggested_action text,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_role text;
  v_report public.mvp_report%rowtype;
  v_key text;
  v_existing public.mvp_review_item%rowtype;
  v_is_update boolean := false;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['support', 'super_admin']);
  v_role := private.p3_actor_role(v_uid);

  if p_report_id is null then
    raise exception 'report_id is required' using errcode = '22023';
  end if;
  if p_suggested_action not in ('warn', 'suspend', 'ban', 'dismiss') then
    raise exception 'invalid suggested_action' using errcode = '22023';
  end if;
  if p_note is null or char_length(btrim(p_note)) < 1 or char_length(p_note) > 500 then
    raise exception 'note must be 1..500 chars' using errcode = '22023';
  end if;

  -- 举报必须存在（用 service definer 跨表读，不暴露 detail / evidence）。
  select * into v_report from public.mvp_report where id = p_report_id;
  if not found then
    raise exception 'report not found' using errcode = 'P0002';
  end if;
  -- 已处置的举报不能再改建议（避免秋后算账式修改）。
  if v_report.status in ('actioned', 'dismissed') then
    raise exception 'report already resolved' using errcode = '23514';
  end if;

  v_key := 'report:' || p_report_id::text || ':' || v_uid::text;

  select * into v_existing from public.mvp_review_item where dedupe_key = v_key;

  if found then
    if v_existing.status <> 'pending' then
      raise exception 'suggestion already reviewed' using errcode = '23514';
    end if;
    v_is_update := true;
    update public.mvp_review_item
       set summary = btrim(p_note),
           payload = jsonb_build_object(
             'suggested_action', p_suggested_action,
             'report_id', p_report_id::text,
             'updated_by', v_uid::text),
           updated_at = now()
     where dedupe_key = v_key
    returning * into v_existing;
  else
    insert into public.mvp_review_item(
      source, source_id, subject_user_id, severity, summary, payload, status, dedupe_key
    ) values (
      'report', p_report_id::text, v_report.target_user_id, 'medium', btrim(p_note),
      jsonb_build_object(
        'suggested_action', p_suggested_action,
        'report_id', p_report_id::text,
        'created_by', v_uid::text),
      'pending', v_key
    )
    returning * into v_existing;
  end if;

  v_out := jsonb_build_object(
    'id', v_existing.id,
    'report_id', p_report_id,
    'suggested_action', p_suggested_action,
    'note', v_existing.summary,
    'status', v_existing.status,
    'created_at', v_existing.created_at,
    'updated_at', v_existing.updated_at);

  -- 显式两个分支（不用 case），让静态校验器的审计字面量扫描能覆盖到。
  if v_is_update then
    perform private.p3_audit(
      v_uid, v_role, 'report_suggest_update', 'report', p_report_id::text,
      null, jsonb_build_object('suggested_action', p_suggested_action), null);
  else
    perform private.p3_audit(
      v_uid, v_role, 'report_suggest_create', 'report', p_report_id::text,
      null, jsonb_build_object('suggested_action', p_suggested_action), null);
  end if;

  return v_out;
end;
$$;

-- ops 复核队列：ops / super_admin 可读。
-- 只读 mvp_review_item(source='report') 的最小字段，join 出举报当前状态，
-- 让 ops 看到"客服建议 vs 超管处置"是否一致。不返回 detail / evidence / email。
create or replace function public.p3_ops_review_queue(
  p_status text default 'pending',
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
  v_uid := private.p3_require_role(array['ops', 'super_admin']);
  v_role := private.p3_actor_role(v_uid);

  if p_status is not null
     and p_status not in ('pending', 'reviewed', 'dismissed', 'escalated') then
    raise exception 'invalid review status' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id,
      'report_id', i.source_id,
      'subject_user_id', i.subject_user_id,
      'severity', i.severity,
      'note', i.summary,
      'suggested_action', i.payload ->> 'suggested_action',
      'status', i.status,
      'decision', i.decision,
      'decision_reason', i.decision_reason,
      'decided_at', i.decided_at,
      'created_at', i.created_at,
      'report_status', r.status,
      'resolution_action', r.resolution_action,
      'handled_by', r.handled_by)
      order by i.created_at desc), '[]'::jsonb)
    into v_out
    from (
      select * from public.mvp_review_item
       where source = 'report'
         and (p_status is null or status = p_status)
       order by created_at desc
       limit least(greatest(coalesce(p_limit, 50), 1), 200)
    ) i
    left join public.mvp_report r on r.id::text = i.source_id;

  perform private.p3_audit(
    v_uid, v_role, 'review_queue_view', 'report', null,
    null, jsonb_build_object('status', p_status, 'limit', p_limit, 'rows', jsonb_array_length(v_out)),
    null);

  return v_out;
end;
$$;

revoke all on function public.p3_support_report_suggest(uuid, text, text) from public, anon, authenticated;
grant execute on function public.p3_support_report_suggest(uuid, text, text) to authenticated, service_role;
revoke all on function public.p3_ops_review_queue(text, int) from public, anon, authenticated;
grant execute on function public.p3_ops_review_queue(text, int) to authenticated, service_role;

comment on function public.p3_support_report_suggest(uuid, text, text) is
  '客服举报建议：support/super_admin 写 mvp_review_item(source=report)，幂等且按建议人隔离；无处置权';
comment on function public.p3_ops_review_queue(text, int) is
  'ops 复核队列：ops/super_admin 读客服建议 + 举报处置状态，不含 detail/evidence/email，无处置权';

commit;
