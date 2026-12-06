-- P4 迁移：约会取消后长期无新安排 → 匹配自动结束
--
-- 规则（产品确认 2026-12-06）：约会进入 cancelled 后，若双方在可配置窗口内
-- 都没有重新提案（date.status 回到 proposed/selected/confirmed），则这段匹配
-- 自动转 cancelled，释放双方回到匹配池。
--   · 判定窗口：app_config matching.cancelled_expiry_hours（{"hours":72}），
--     服务端每 10 分钟调用一次；缺省 72 小时；
--   · 只处理 status='mutual_yes' 的匹配（cancel order 会先把 date 置 cancelled，
--     match 回 mutual_yes 等待重新提案）；
--   · 结束时给双方写站内通知，close_reason='date_cancelled_expired'。
-- 权限：仅 service_role 可执行（服务端定时任务调用）。
--
-- 幂等：create or replace function；可重复执行。

begin;

insert into public.app_config(key, value, description)
values ('matching.cancelled_expiry_hours', '{"hours":72}'::jsonb, '约会取消后未重新提案的自动结束窗口（小时）')
on conflict (key) do nothing;

create or replace function public.p4_expire_cancelled_matches(p_hours int default 72)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hours int := greatest(coalesce(p_hours, 72), 1);
  v_ids uuid[];
  v_out jsonb;
begin
  select coalesce(array_agg(m.id), '{}'::uuid[]) into v_ids
    from public.mvp_match m
   where m.status = 'mutual_yes'
     and exists (
       select 1 from public.mvp_date d
        where d.match_id = m.id
          and d.status = 'cancelled'
          and d.cancelled_at is not null
          and d.cancelled_at < now() - make_interval(hours => v_hours)
     )
     and not exists (
       select 1 from public.mvp_date d
        where d.match_id = m.id
          and d.status in ('proposed', 'selected', 'confirmed')
     );

  if array_length(v_ids, 1) is null then
    return '[]'::jsonb;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'matchId', m.id, 'userA', m.user_a, 'userB', m.user_b)), '[]'::jsonb)
    into v_out
    from public.mvp_match m
   where m.id = any(v_ids);

  update public.mvp_match
     set status = 'cancelled',
         close_reason = 'date_cancelled_expired',
         closed_at = now(),
         updated_at = now()
   where id = any(v_ids)
     and status = 'mutual_yes';

  insert into public.mvp_notification(user_id, type, title, body, payload)
  select u.uid, 'system', '这段匹配已结束',
         '约会取消后一段时间没有新的安排，匹配已自动结束。',
         jsonb_build_object('matchId', m.id, 'reason', 'date_cancelled_expired')
    from public.mvp_match m
    cross join lateral (values (m.user_a), (m.user_b)) u(uid)
   where m.id = any(v_ids);

  return v_out;
end;
$$;

revoke all on function public.p4_expire_cancelled_matches(int) from public, anon, authenticated;
grant execute on function public.p4_expire_cancelled_matches(int) to service_role;

comment on function public.p4_expire_cancelled_matches(int) is
  '把「约会已取消且窗口内没有新提案」的 mutual_yes 匹配自动结束并通知双方；仅 service_role 可调用';

commit;