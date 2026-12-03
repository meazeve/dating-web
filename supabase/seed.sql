-- =============================================================================
-- seed.sql —— 仅供本地开发的假数据测试账号
-- 全部为虚构数据：手机号 19900000000 / 19900000001 为中国移动号段占位假号，
-- 不含任何真实 PII。生产环境禁止加载本文件。
-- 依赖：migrations/0001_init.sql 已应用；Supabase 本地栈已启动。
-- =============================================================================

-- 说明：users.id 必须与 Supabase Auth 用户 UUID 一致才能通过 RLS 读写自身。
-- 两个测试账号 A / B 的占位 UUID（请替换成 Studio → Authentication 里实际 Add user
-- 得到的 UUID；未替换时仅 service_role 可见，不影响表结构与策略验证）。
--   A: 11111111-1111-4111-8111-111111111111
--   B: 22222222-2222-4222-8222-222222222222

insert into public.users (id, created_time, name, username, avatar_url, phone)
values
  ('11111111-1111-4111-8111-111111111111', now(), '测试用户A', 'test_a', null, '19900000000'),
  ('22222222-2222-4222-8222-222222222222', now(), '测试用户B', 'test_b', null, '19900000001')
on conflict (id) do nothing;

insert into public.profiles (
  user_id, birth_date, city, height_cm, education_level, occupation,
  relationship_status, wants_kids, bio_text, expect_text, photo_urls,
  big5_openness, big5_conscientiousness, big5_extraversion,
  big5_agreeableness, big5_neuroticism, traits, disabled,
  created_time, last_modification_time
)
values
  ('11111111-1111-4111-8111-111111111111', '1995-06-15', '上海', 175, '本科', '工程师',
    array['single'], 1, '假数据：喜欢徒步', '假数据：想认识真诚的人', array[]::text[],
    70, 60, 55, 65, 40, array_fill(0.01::real, ARRAY[47])::vector(47), false,
    now(), now()),
  ('22222222-2222-4222-8222-222222222222', '1997-09-20', '上海', 168, '硕士', '设计师',
    array['single'], 0, '假数据：喜欢宠物', '假数据：周末咖啡', array[]::text[],
    80, 50, 70, 60, 35, array_fill(0.01::real, ARRAY[47])::vector(47), false,
    now(), now())
on conflict (user_id) do nothing;

insert into public.search_preferences (user_id, gender_ids, age_min, age_max, height_min_cm, city, max_distance_km)
values
  ('11111111-1111-4111-8111-111111111111', array['female'], 22, 35, 160, '上海', 50),
  ('22222222-2222-4222-8222-222222222222', array['male'], 24, 38, 170, '上海', 50)
on conflict (user_id) do nothing;

insert into public.compatibility_prompts (id, question, answer_type, multiple_choice_options, category, importance_score)
values
  (1, '你喜欢宠物吗？', 'multiple_choice', '["喜欢","不喜欢","无所谓"]'::jsonb, 'lifestyle', 1),
  (2, '你理想的周末是怎样的？', 'free_response', null::jsonb, 'lifestyle', 0.5)
on conflict (id) do nothing;

insert into public.compatibility_answers (creator_id, question_id, answer, importance, pref_choices, explanation)
values
  ('11111111-1111-4111-8111-111111111111', 1, '"喜欢"'::jsonb, 2, array[0], '假数据回答'),
  ('22222222-2222-4222-8222-222222222222', 1, '"喜欢"'::jsonb, 1, array[0], '假数据回答')
on conflict (creator_id, question_id) do nothing;

-- 一条假的匹配分快照（gate 通过，双向意愿均为"愿意见"，几何平均分 0.8）
insert into public.compatibility_scores (
  user_a, user_b, score, score_low, score_high, desire_a2b, desire_b2a,
  willing_a2b, willing_b2a, gate_status, shared_answers, reason
)
values (
  '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  0.8, 0.7, 0.9, 0.8, 0.8, 1, 1, 'pass', 2,
  '{"summary": "假数据：同城且都喜欢宠物"}'::jsonb
)
on conflict on constraint compatibility_scores_pair_uniq do nothing;
