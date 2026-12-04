-- P4 demo 激活：仅演示配置，非产品确认
-- ------------------------------------------------------------------
-- 本文件只做两件事，供 MVP 端到端演示：
--   1) 把 p2_field_registry.confirmed_at 置为时间（让准入不再返回 field_set_unconfirmed）
--   2) 按 docs/MVP_CONTRACT.md §6.1 / backend/core/constants.cjs PRODUCT_DEFAULTS upsert app_config
--
-- 警告：这些阈值（9/12 字段、hard_gate 置信度 0.8、每周 1 个匹配等）都是演示值，
-- **不是产品已确认的规则**。生产/真实用户环境不得执行本文件；产品确认后由运营逐项确认。
-- 与表结构分离，便于产品确认后撤销/替换。可重复执行。
begin;

-- ---------- 1. 字段登记视为已确认（仅 demo） ----------
update public.p2_field_registry
   set confirmed_at = now()
 where confirmed_at is null;

-- 自检：必须 12/12 已确认，否则准入仍会阻断
do $$
declare
  v_total int;
  v_confirmed int;
begin
  select count(*), count(confirmed_at) into v_total, v_confirmed
    from public.p2_field_registry where is_required;
  if v_total = 0 then
    raise exception 'p2_field_registry 为空：请先执行 p2_onboarding/002_field_registry_seed.sql';
  end if;
  if v_confirmed < v_total then
    raise exception '字段登记未全部确认：%/%', v_confirmed, v_total;
  end if;
end $$;

-- ---------- 2. 默认阈值与开关（演示值） ----------
insert into public.app_config (key, value, description, confirmed_at) values
  ('onboarding.max_turns',
   '{"max": 15}'::jsonb,
   '本人消息条数达到后强制进入 S4；演示值', now()),

  ('onboarding.admission_min_answered',
   '{"min": 9}'::jsonb,
   '确认后入池所需 answered 字段数；演示值 9/12，未产品确认', now()),

  ('onboarding.admission_min_confidence',
   '{"min": 0.8}'::jsonb,
   'hard_gate 字段最低置信度；演示值 0.8，未产品确认', now()),

  ('onboarding.min_criteria_answered',
   '{"min": 3, "max": 5}'::jsonb,
   '进入确认页前至少覆盖的判据数；演示值', now()),

  ('matching.cadence',
   '{"kind": "weekly", "dayOfWeek": 1, "hour": 9, "timezone": "Asia/Shanghai"}'::jsonb,
   '每周匹配一次的调度；MVP 默认周一 09:00（Asia/Shanghai）', now()),

  ('matching.weekly_quota',
   '{"count": 1}'::jsonb,
   '每用户每周最多发布的匹配数；MVP 先 1，未产品确认', now()),

  ('matching.male_requires_review',
   '{"enabled": true}'::jsonb,
   '男性用户资料确认后进入人工审核；演示值', now()),

  ('matching.strict_gender_gate',
   '{"enabled": true}'::jsonb,
   '双向性别硬门；demo 启用', now()),

  ('decision.ttl_hours',
   '{"hours": 72}'::jsonb,
   '匹配发布后未表态的过期时间；演示值', now()),

  ('date.proposals_min',
   '{"min": 3}'::jsonb,
   '一次约会至少提供的方案数；演示值', now()),

  ('date.proposals_max',
   '{"max": 5}'::jsonb,
   '一次约会最多提供的方案数；演示值', now()),

  ('date.confirm_ttl_hours',
   '{"hours": 24}'::jsonb,
   '选择方案后提案方确认时限；演示值', now()),

  ('safety.checkin_window_hours',
   '{"hours": 24}'::jsonb,
   '约会前后可安全签到的窗口；演示值', now()),

  ('notifications.email_enabled',
   '{"enabled": false}'::jsonb,
   'MVP 只做站内通知', now()),

  ('privacy.min_candidate_projection',
   '{"fields": ["display_name", "age_band", "city"], "note": "候选卡只读投影；照片另行授权"}'::jsonb,
   '匹配对象可见的最小字段集合；demo 规则', now()),

  ('demo.mode',
   '{"enabled": true}'::jsonb,
   'demo bootstrap 已激活；生产环境必须为 false 或删除该行', now())
on conflict (key) do update
  set value = excluded.value,
      description = excluded.description,
      confirmed_at = now();

commit;

-- ---------- 回滚片段（注释，恢复准入阻断） ----------
-- 产品确认前撤回 demo 激活时，手工执行以下语句；不要删除字段登记行本身：
--
-- begin;
--   -- 1) 字段登记回到“未确认” -> p2 准入返回 field_set_unconfirmed
--   update public.p2_field_registry set confirmed_at = null;
--
--   -- 2) 阈值配置回到“未确认” -> p2 准入返回 admission_rule_unconfirmed
--   update public.app_config set confirmed_at = null
--    where key in (
--      'onboarding.max_turns',
--      'onboarding.admission_min_answered',
--      'onboarding.admission_min_confidence',
--      'onboarding.min_criteria_answered',
--      'matching.cadence',
--      'matching.weekly_quota',
--      'matching.male_requires_review',
--      'matching.strict_gender_gate',
--      'decision.ttl_hours',
--      'date.proposals_min',
--      'date.proposals_max',
--      'date.confirm_ttl_hours',
--      'safety.checkin_window_hours',
--      'notifications.email_enabled',
--      'privacy.min_candidate_projection'
--    );
--
--   -- 3) 关闭 demo 标记（保留行以便审计）
--   update public.app_config
--      set value = '{"enabled": false}'::jsonb, confirmed_at = null
--    where key = 'demo.mode';
-- commit;
--
-- 回滚后自检应为：p2_field_registry.confirmed_at 全空、app_config.confirmed_at 全空、
-- 任何 confirm 都返回 admitted=false 且 admissionReason 为 field_set_unconfirmed / admission_rule_unconfirmed。

-- 执行后自检（人工查看）：预期 confirmed 全非空，demo.mode=true
select key, value, confirmed_at is not null as confirmed
  from public.app_config
 order by key;
