-- 缺资料暂停：dialogue session 增加 paused 状态
-- 对话遇到分身没把握的资料会先暂停等本人补充，而不是编造继续。
alter table public.mvp_dialogue_session
  drop constraint if exists mvp_dialogue_session_status_check;
alter table public.mvp_dialogue_session
  add constraint mvp_dialogue_session_status_check
  check (status in ('pending', 'running', 'done', 'failed', 'paused'));
