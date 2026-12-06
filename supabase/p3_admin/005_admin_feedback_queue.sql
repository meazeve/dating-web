-- P3 迁移：客服约会反馈队列（只读 + 封号建议，不含处置权）
--
-- 背景：产品 API 的约会反馈落在 public.mvp_feedback（p4_mvp），但后台没有读取入口。
--   本迁移补上与「举报队列」同款的最小权限通道：
--     · 客服只读反馈队列（support / super_admin），每次查看写 feedback_queue_view 审计；
--     · 客服可提交 warn / suspend / ban 建议，写 mvp_review_item(source='feedback')，
--       被建议处置的对象是这条约会里的「对方」，不是反馈作者；
--     · ops 复核队列扩展为同时读 report 与 feedback 两类建议；
--     · 每条反馈自动镜像一张 support_tickets 工单（category=other），
--       让已经习惯工单流的客服也能按工单处理，两处入口读的是同一条业务记录。
--
-- 幂等：create or replace function / drop trigger if exists；可重复执行。
-- 执行顺序：001 → 002 → 003 → 004 → 005 → notify pgrst, 'reload schema'。

begin;

-- 审计动作枚举补 feedback_queue_view / feedback_suggest_create / feedback_suggest_update。
alter table public.admin_audit_log
  drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check check (action in (
    'role_grant', 'role_revoke', 'user_ban', 'user_unban', 'profile_view', 'data_export',
    'model_config_change', 'ticket_create', 'ticket_reply', 'ticket_status_change',
    'provider_registry_change', 'report_queue_view',
    'report_suggest_create', 'report_suggest_update', 'review_queue_view',
    'feedback_queue_view', 'feedback_suggest_create', 'feedback_suggest_update',
    'login_success', 'login_failed', 'login_denied', 'logout', 'authz_denied',
    'ops_user_list', 'ops_user_detail', 'ticket_transition_rejected'));

-- target_type 枚举补 feedback。
alter table public.admin_audit_log
  drop constraint if exists admin_audit_log_target_type_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_target_type_check check (target_type in (
    'user', 'role', 'ban', 'ticket', 'model_config', 'llm_usage', 'export', 'app', 'endpoint',
    'provider_registry', 'report', 'feedback'));

-- 复核来源枚举补 feedback。
alter table public.mvp_review_item
  drop constraint if exists mvp_review_item_source_check;
alter table public.mvp_review_item
  add constraint mvp_review_item_source_check check (source in (
    'decision_support', 'moderation', 'report', 'feedback'));

-- 客服反馈队列：只读，volatile（写审计）。返回最小必要字段，不含邮箱。
-- 被反馈对象（peer_user_id）由 mvp_feedback.date_id → mvp_date.match_id → mvp_match 推导。
create or replace function public.p3_support_feedback_queue(
  p_safety text default null,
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

  if p_safety is not null and p_safety not in ('safe', 'unsafe') then
    raise exception 'invalid feedback safety' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', f.id,
      'date_id', f.date_id,
      'match_id', m.id,
      'user_id', f.user_id,
      'peer_user_id', case when m.user_a = f.user_id then m.user_b else m.user_a end,
      'met', f.met,
      'safety', f.safety,
      'would_meet_again', f.would_meet_again,
      'rating', f.rating,
      'has_note', f.note is not null,
      'note', f.note,
      'suggestion_status', s.status,
      'suggested_action', s.payload ->> 'suggested_action',
      'suggestion_note', s.summary,
      'review_decision', s.decision,
      'review_decision_reason', s.decision_reason,
      'created_at', f.created_at)
      order by f.created_at desc), '[]'::jsonb)
    into v_out
    from (
      select * from public.mvp_feedback
       where (p_safety is null or safety = p_safety)
       order by created_at desc
       limit least(greatest(coalesce(p_limit, 50), 1), 200)
    ) f
    left join public.mvp_date d on d.id = f.date_id
    left join public.mvp_match m on m.id = d.match_id
    left join lateral (
      select status, summary, payload, decision, decision_reason
        from public.mvp_review_item
       where source = 'feedback'
         and source_id = f.id::text
         and dedupe_key = 'feedback:' || f.id::text || ':' || v_uid::text
       limit 1
    ) s on true;

  perform private.p3_audit(
    v_uid, v_role, 'feedback_queue_view', 'feedback', null,
    null, jsonb_build_object('safety', p_safety, 'limit', p_limit, 'rows', jsonb_array_length(v_out)),
    null);

  return v_out;
end;
$$;

-- 客服提交/更新反馈建议。dedupe_key = 'feedback:<feedback_id>:<support_uid>'，
-- 同一客服对同一条反馈只有一条建议；被建议处置对象取约会的对方。
create or replace function public.p3_support_feedback_suggest(
  p_feedback_id uuid,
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
  v_feedback public.mvp_feedback%rowtype;
  v_peer uuid;
  v_match uuid;
  v_severity text;
  v_key text;
  v_existing public.mvp_review_item%rowtype;
  v_is_update boolean := false;
  v_audit_action text;
  v_out jsonb;
begin
  v_uid := private.p3_require_role(array['support', 'super_admin']);
  v_role := private.p3_actor_role(v_uid);

  if p_feedback_id is null then
    raise exception 'feedback_id is required' using errcode = '22023';
  end if;
  if p_suggested_action not in ('warn', 'suspend', 'ban') then
    raise exception 'invalid suggested_action' using errcode = '22023';
  end if;
  if p_note is null or char_length(btrim(p_note)) < 1 or char_length(p_note) > 500 then
    raise exception 'note must be 1..500 chars' using errcode = '22023';
  end if;

  select * into v_feedback from public.mvp_feedback where id = p_feedback_id;
  if not found then
    raise exception 'feedback not found' using errcode = 'P0002';
  end if;

  select d.match_id,
         case when m.user_a = v_feedback.user_id then m.user_b else m.user_a end
    into v_match, v_peer
    from public.mvp_date d
    join public.mvp_match m on m.id = d.match_id
   where d.id = v_feedback.date_id;
  if v_peer is null then
    raise exception 'feedback has no peer' using errcode = 'P0002';
  end if;

  v_severity := case when v_feedback.safety = 'unsafe' then 'high' else 'medium' end;
  v_key := 'feedback:' || p_feedback_id::text || ':' || v_uid::text;

  select * into v_existing from public.mvp_review_item where dedupe_key = v_key;

  if found then
    if v_existing.status <> 'pending' then
      raise exception 'suggestion already reviewed' using errcode = '23514';
    end if;
    v_is_update := true;
    v_audit_action := 'feedback_suggest_update';
    update public.mvp_review_item
       set summary = btrim(p_note),
           severity = v_severity,
           match_id = v_match,
           subject_user_id = v_peer,
           payload = jsonb_build_object(
             'suggested_action', p_suggested_action,
             'feedback_id', p_feedback_id::text,
             'safety', v_feedback.safety,
             'updated_by', v_uid::text),
           updated_at = now()
     where dedupe_key = v_key
    returning * into v_existing;
    v_out := to_jsonb(v_existing);
  else
    v_audit_action := 'feedback_suggest_create';
    insert into public.mvp_review_item(
      source, source_id, subject_user_id, match_id, severity, summary, payload, status, dedupe_key
    ) values (
      'feedback', p_feedback_id::text, v_peer, v_match, v_severity, btrim(p_note),
      jsonb_build_object(
        'suggested_action', p_suggested_action,
        'feedback_id', p_feedback_id::text,
        'safety', v_feedback.safety),
      'pending', v_key)
    returning * into v_existing;
    v_out := to_jsonb(v_existing);
  end if;

  perform private.p3_audit(
    v_uid, v_role, v_audit_action, 'feedback', p_feedback_id::text,
    null, jsonb_build_object(
      'suggested_action', p_suggested_action,
      'is_update', v_is_update,
      'review_item_id', v_existing.id),
    null);

  return jsonb_build_object(
    'id', v_existing.id,
    'feedback_id', p_feedback_id,
    'subject_user_id', v_peer,
    'suggested_action', p_suggested_action,
    'note', v_existing.summary,
    'status', v_existing.status,
    'is_update', v_is_update);
end;
$$;

-- ops 复核队列：扩展为同时读 report 与 feedback 两类建议。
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
      'source', i.source,
      'source_id', i.source_id,
      'report_id', case when i.source = 'report' then i.source_id else null end,
      'feedback_id', case when i.source = 'feedback' then i.source_id else null end,
      'subject_user_id', i.subject_user_id,
      'match_id', i.match_id,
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
      'handled_by', r.handled_by,
      'feedback_safety', f.safety)
      order by i.created_at desc), '[]'::jsonb)
    into v_out
    from (
      select * from public.mvp_review_item
       where source in ('report', 'feedback')
         and (p_status is null or status = p_status)
       order by created_at desc
       limit least(greatest(coalesce(p_limit, 50), 1), 200)
    ) i
    left join public.mvp_report r on i.source = 'report' and r.id::text = i.source_id
    left join public.mvp_feedback f on i.source = 'feedback' and f.id::text = i.source_id;

  perform private.p3_audit(
    v_uid, v_role, 'review_queue_view', 'report', null,
    null, jsonb_build_object('status', p_status, 'limit', p_limit, 'rows', jsonb_array_length(v_out)),
    null);

  return v_out;
end;
$$;

-- 反馈镜像成客服工单：AFTER INSERT 触发，插入失败不阻断反馈本身。
create or replace function private.p3_feedback_to_ticket()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    insert into public.support_tickets(user_id, subject, category, status, priority)
    values (
      new.user_id,
      '约会反馈 · ' || case when new.safety = 'unsafe' then '安全预警' else '体验反馈' end,
      'other',
      'open',
      case when new.safety = 'unsafe' then 'high' else 'normal' end);
  exception when others then
    null;
  end;
  return new;
end;
$$;

drop trigger if exists mvp_feedback_mirror_ticket on public.mvp_feedback;
create trigger mvp_feedback_mirror_ticket
  after insert on public.mvp_feedback
  for each row execute function private.p3_feedback_to_ticket();

revoke all on function public.p3_support_feedback_queue(text, int) from public, anon, authenticated;
grant execute on function public.p3_support_feedback_queue(text, int) to authenticated, service_role;
revoke all on function public.p3_support_feedback_suggest(uuid, text, text) from public, anon, authenticated;
grant execute on function public.p3_support_feedback_suggest(uuid, text, text) to authenticated, service_role;
revoke all on function public.p3_ops_review_queue(text, int) from public, anon, authenticated;
grant execute on function public.p3_ops_review_queue(text, int) to authenticated, service_role;

comment on function public.p3_support_feedback_queue(text, int) is
  '客服约会反馈队列（只读）：support / super_admin 可读 mvp_feedback 最小字段并写 feedback_queue_view 审计；不含邮箱、无处置权';
comment on function public.p3_support_feedback_suggest(uuid, text, text) is
  '客服反馈建议：support/super_admin 写 mvp_review_item(source=feedback)，被建议对象为约会对方；无处置权';
comment on function public.p3_ops_review_queue(text, int) is
  'ops 复核队列：ops/super_admin 读客服建议（report + feedback）与处置状态，不含 detail/evidence/email，无处置权';

commit;