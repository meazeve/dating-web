begin;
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
      'reporter_id', r.reporter_id,
      'target_user_id', r.target_user_id,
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

commit;
