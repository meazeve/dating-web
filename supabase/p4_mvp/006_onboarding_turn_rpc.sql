-- 006: onboarding 单轮合并 RPC —— 把 7 次串行 REST 合并成 2 次
-- 背景：悉尼→阿里云跨区 RTT ~0.7-1.5s/次，postMessage 串行 7 次 ≈ 5.6s。
-- 拆法（LLM 在中间，无法单 RPC 覆盖全程）：
--   begin_turn : 幂等查 + 读会话/消息/草稿 + 写用户消息 + turn_count++   (3-4 次 → 1)
--   finish_turn: 写草稿(乐观锁) + 写分身消息 + 写幂等结果                 (3 次 → 1)
-- 语义与逐条 REST 完全一致：同 clientMessageId 同 hash 重放、异 hash 409、草稿版本冲突 409。

create or replace function public.p4_onboarding_begin_turn(
  p_user_id uuid,
  p_session_id uuid,
  p_client_message_id uuid,
  p_content text,
  p_intent text,
  p_request_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session public.onboarding_session%rowtype;
  v_messages jsonb;
  v_draft jsonb;
  v_idem public.mvp_idempotency%rowtype;
  v_user_msg public.onboarding_message%rowtype;
begin
  -- 1) 幂等：同键同 hash 直接重放
  select * into v_idem from public.mvp_idempotency
   where scope = 'onboarding_message' and key = p_client_message_id::text and user_id = p_user_id;
  if found then
    if v_idem.expires_at is not null and v_idem.expires_at <= now() then
      delete from public.mvp_idempotency
       where scope = 'onboarding_message' and key = p_client_message_id::text and user_id = p_user_id;
      v_idem := null;
    else
      if v_idem.request_hash is not null and v_idem.request_hash <> p_request_hash then
        raise exception 'idempotency_conflict' using errcode = 'P0001';
      end if;
      return jsonb_build_object('replay', v_idem.response_json);
    end if;
  end if;

  -- 2) 会话
  select * into v_session from public.onboarding_session
   where id = p_session_id for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_session.user_id <> p_user_id then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  if v_session.state not in ('S0_opening','S1_self','S2_expect','S3_gaps','S4_confirm') then
    raise exception 'state_invalid' using errcode = 'P0001';
  end if;

  -- 3) 用户消息（幂等：同会话同 client_message_id 已存在则复用）
  select * into v_user_msg from public.onboarding_message
   where session_id = p_session_id and client_message_id = p_client_message_id;
  if not found then
    insert into public.onboarding_message
      (session_id, user_id, role, content, client_message_id, intent, extracted_fields)
    values
      (p_session_id, p_user_id, 'user', p_content, p_client_message_id, p_intent, '{}'::jsonb)
    returning * into v_user_msg;
    update public.onboarding_session
       set turn_count = turn_count + 1
     where id = p_session_id
    returning * into v_session;
  end if;

  -- 4) 消息列表 + 草稿
  select coalesce(jsonb_agg(to_jsonb(m) order by m.id), '[]'::jsonb) into v_messages
    from public.onboarding_message m where m.session_id = p_session_id;
  select to_jsonb(d) into v_draft from public.onboarding_profile_draft d where d.user_id = p_user_id;

  return jsonb_build_object(
    'session', to_jsonb(v_session),
    'messages', v_messages,
    'draft', v_draft,
    'userMessage', to_jsonb(v_user_msg)
  );
end;
$$;

create or replace function public.p4_onboarding_finish_turn(
  p_user_id uuid,
  p_session_id uuid,
  p_client_message_id uuid,
  p_request_hash text,
  p_version_no int,
  p_fields jsonb,
  p_open_questions jsonb,
  p_agent_content text,
  p_result jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_draft public.onboarding_profile_draft%rowtype;
  v_agent public.onboarding_message%rowtype;
  v_next int;
begin
  -- 1) 草稿乐观锁写入
  select * into v_draft from public.onboarding_profile_draft
   where user_id = p_user_id for update;
  if found then
    if p_version_no is not null and p_version_no <> v_draft.version_no then
      raise exception 'draft_version_conflict' using errcode = 'P0001';
    end if;
    v_next := v_draft.version_no + 1;
    update public.onboarding_profile_draft
       set session_id = p_session_id,
           version_no = v_next,
           fields_jsonb = coalesce(p_fields, fields_jsonb),
           open_questions = coalesce(p_open_questions, open_questions),
           updated_time = now()
     where user_id = p_user_id;
  else
    v_next := 1;
    insert into public.onboarding_profile_draft
      (user_id, session_id, version_no, fields_jsonb, open_questions, updated_time)
    values
      (p_user_id, p_session_id, v_next, coalesce(p_fields, '{}'::jsonb),
       coalesce(p_open_questions, '[]'::jsonb), now());
  end if;

  -- 2) 分身消息
  insert into public.onboarding_message
    (session_id, user_id, role, content, client_message_id, intent, extracted_fields)
  values
    (p_session_id, p_user_id, 'agent', p_agent_content, null, 'onboarding_reply', '{}'::jsonb)
  returning * into v_agent;

  -- 3) 幂等结果（把真实分身消息与草稿版本合并进存储的 result，保证重放完整）
  insert into public.mvp_idempotency
    (scope, key, user_id, method, path, request_hash, response_json, status, expires_at)
  values
    ('onboarding_message', p_client_message_id::text, p_user_id, 'POST',
     '/api/onboarding/sessions/' || p_session_id::text || '/messages',
     p_request_hash,
     coalesce(p_result, '{}'::jsonb)
       || jsonb_build_object('message', to_jsonb(v_agent), 'draftVersion', v_next),
     1, now() + interval '24 hours')
  on conflict (scope, key, user_id) do update
    set request_hash = excluded.request_hash,
        response_json = excluded.response_json,
        status = excluded.status,
        expires_at = excluded.expires_at;

  return jsonb_build_object('draftVersion', v_next, 'agentMessage', to_jsonb(v_agent));
end;
$$;

-- PostgREST 只给 service_role 调用（与现有 p4_* RPC 一致）
revoke all on function public.p4_onboarding_begin_turn(uuid, uuid, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.p4_onboarding_finish_turn(uuid, uuid, uuid, text, int, jsonb, jsonb, text, jsonb) from public, anon, authenticated;
grant execute on function public.p4_onboarding_begin_turn(uuid, uuid, uuid, text, text, text) to service_role;
grant execute on function public.p4_onboarding_finish_turn(uuid, uuid, uuid, text, int, jsonb, jsonb, text, jsonb) to service_role;
