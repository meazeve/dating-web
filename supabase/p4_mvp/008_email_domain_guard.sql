-- P4 迁移：注册邮箱域名白名单（auth.users 插入前校验）
--
-- 目标：公开注册只接受主流邮箱服务商域名，防止一次性/临时邮箱批量注册。
--   · 白名单默认内置（与 backend/core/constants.cjs 的 EMAIL_DOMAIN_ALLOWLIST 保持一致）；
--   · 运行期可在 app_config 写入 auth.email_domain_allowlist（jsonb 数组）整体覆盖；
--   · 通过 GoTrue 的注册最终都会 INSERT auth.users，因此触发器是唯一的强制点；
--   · 不设角色豁免：包括 GoTrue 与运维直连在内的所有 INSERT 都校验；
--     确有内部账号需要时，向 app_config auth.email_domain_allowlist 追加域名。
--
-- 幂等：create or replace function + drop trigger if exists。
-- 执行顺序：008 → notify pgrst, 'reload schema'。

begin;

insert into public.app_config(key, value, description)
values (
  'auth.email_domain_allowlist',
  '["qq.com","foxmail.com","163.com","126.com","yeah.net","sina.com","sina.cn","sohu.com","139.com","189.cn","21cn.com","aliyun.com","gmail.com","googlemail.com","outlook.com","hotmail.com","live.com","msn.com","icloud.com","me.com","yahoo.com","proton.me","protonmail.com","zoho.com"]'::jsonb,
  '注册邮箱域名白名单（覆盖内置默认；改动后立即生效）'
)
on conflict (key) do nothing;

create or replace function private.p4_auth_email_domain_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_domain text;
  v_allow jsonb;
  v_ok boolean := false;
begin
  v_domain := lower(split_part(coalesce(new.email, ''), '@', 2));
  if v_domain = '' then
    raise exception 'email domain required' using errcode = '23514';
  end if;

  select value into v_allow from public.app_config where key = 'auth.email_domain_allowlist';
  if v_allow is null or jsonb_typeof(v_allow) <> 'array' then
    v_allow := '["qq.com","foxmail.com","163.com","126.com","yeah.net","sina.com","sina.cn","sohu.com","139.com","189.cn","21cn.com","aliyun.com","gmail.com","googlemail.com","outlook.com","hotmail.com","live.com","msn.com","icloud.com","me.com","yahoo.com","proton.me","protonmail.com","zoho.com"]'::jsonb;
  end if;

  select exists (
    select 1 from jsonb_array_elements_text(v_allow) item
     where lower(item) = v_domain
  ) into v_ok;

  if not v_ok then
    raise exception 'email domain not allowed: %', v_domain using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists p4_auth_email_domain_guard on auth.users;
create trigger p4_auth_email_domain_guard
  before insert on auth.users
  for each row execute function private.p4_auth_email_domain_guard();

comment on function private.p4_auth_email_domain_guard() is
  '注册邮箱域名白名单校验：仅允许 app_config auth.email_domain_allowlist 中的域名；运维直连不受限';

commit;