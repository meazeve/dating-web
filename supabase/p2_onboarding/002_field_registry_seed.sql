-- 追加种子：12 字段登记（草稿，待产品确认）
-- 未确认时 confirmed_at 全为空 -> 确认事务必然返回 field_set_unconfirmed -> 任何账号都不会入池。
-- 这是刻意设计：未确认的规则必须阻断，不能默认放行（契约.md §3）。
begin;

insert into public.p2_field_registry (field_key, label, field_type, sensitivity, is_required, min_confidence, value_schema, sort_order) values
  ('display_name',      '怎么称呼你',        'fact',      'low',    true, null, '{"kind":"text","minLength":1,"maxLength":40}',  1),
  ('gender',            '性别',              'fact',      'high',   true, 0.80, '{"kind":"enum","values":["female","male","nonbinary","undisclosed"],"locked_after_confirm":true}', 2),
  ('birth_date',        '出生日期',          'fact',      'high',   true, null, '{"kind":"date","format":"YYYY-MM-DD"}',         3),
  ('city',              '常住城市',          'fact',      'medium', true, null, '{"kind":"text","minLength":1,"maxLength":40}',  4),
  ('height_cm',         '身高',              'fact',      'medium', true, null, '{"kind":"integer","min":100,"max":250}',        5),
  ('education_level',   '学历',              'fact',      'medium', true, null, '{"kind":"enum","values":["high_school","associate","bachelor","master","doctorate","prefer_not_to_say"]}', 6),
  ('occupation',        '职业',              'fact',      'medium', true, null, '{"kind":"text","minLength":1,"maxLength":60}',  7),
  ('relationship_status','期待的恋爱状态',   'value',     'medium', true, null, '{"kind":"array","items":["casual","short_term","long_term","marriage","open"],"maxItems":5}', 8),
  ('wants_kids',        '是否要孩子',        'value',     'medium', true, null, '{"kind":"enum","values":["yes","maybe","no","undecided"]}', 9),
  ('bio_text',          '关于我',            'value',     'medium', true, null, '{"kind":"text","maxLength":2000}',              10),
  ('expect_text',       '我想认识的人',      'value',     'medium', true, null, '{"kind":"text","maxLength":2000}',              11),
  ('gender_preference', '想认识的人的性别',  'hard_gate', 'high',   true, 0.80, '{"kind":"array","items":["female","male","nonbinary","undisclosed"],"maxItems":4}', 12)
on conflict (field_key) do nothing;

commit;

-- 执行后自检：预期 confirmed=0。若不在 0，说明有人提前解锁了准入（或复用了旧库）。
-- 这条输出是给人看的：全员 admitted=false / S5_confirmed_not_eligible 是预期行为，不是 bug。
select count(*) filter (where confirmed_at is not null) as confirmed,
       count(*) as total,
       'confirmed=0 表示准入仍被阻断（预期）' as note
  from public.p2_field_registry;

-- 产品确认字段名单后，单独执行（不要与本文件一起自动化）：
-- update public.p2_field_registry set confirmed_at = now() where confirmed_at is null;
-- update public.app_config set value = '{"min": 9}', confirmed_at = now()
--   where key = 'onboarding.admission_min_answered';
-- update public.app_config set value = '{"min": 0.8}', confirmed_at = now()
--   where key = 'onboarding.admission_min_confidence';
