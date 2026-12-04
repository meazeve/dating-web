-- P3 完整资料层：标签 + 12 字段 + 照片库 + 分身知识问答
-- 依赖：public.p1_profiles（p1_standalone/001_profiles.sql）。独立脚本，不并入旧 migrations/0001_init.sql。
-- 风格沿用 p1_standalone：uuid references auth.users(id) + enable row level security + revoke all from anon。
-- 2026-12-04 新增：自定义标签（tags）、照片库真实化（storage bucket + 元数据表）、kb_qa 补齐。
begin;

-- ---------- 0. 前置检查 ----------
do $$
begin
  if to_regclass('auth.users') is null then
    raise exception '缺少 auth.users：必须在 Supabase 实例上执行';
  end if;
  if to_regclass('public.p1_profiles') is null then
    raise exception '缺少 public.p1_profiles：请先执行 p1_standalone/001_profiles.sql';
  end if;
end $$;

create extension if not exists pgcrypto with schema extensions;

-- ---------- 1. 标签数组校验函数 ----------
-- CHECK 约束里不能写子查询，所以用 immutable 函数包一层。
-- 规则：最多 12 个，每个 1–20 字符，去掉首尾空格后不能为空，不允许重复。
create or replace function public.p3_tags_ok(tags text[])
returns boolean
language sql
immutable
as $$
  select coalesce(array_length(tags, 1), 0) <= 12
     and coalesce((select bool_and(char_length(btrim(t)) between 1 and 20) from unnest(tags) as t), true)
     and coalesce((select count(*) = count(distinct btrim(t)) from unnest(tags) as t), true);
$$;

-- ---------- 2. 扩展 p1_profiles：12 字段 + 自定义标签 ----------
-- 不新建第二张资料表：一人一行资料是唯一真源，拆两张表迟早出现"两处都填了、值不一样"。
alter table public.p1_profiles
  add column if not exists display_name text not null default ''
    check (char_length(display_name) <= 40),
  add column if not exists gender text
    check (gender in ('female', 'male', 'nonbinary', 'undisclosed')),
  add column if not exists birth_date date,
  add column if not exists city text not null default ''
    check (char_length(city) <= 40),
  add column if not exists height_cm integer
    check (height_cm between 100 and 250),
  add column if not exists education_level text
    check (education_level in ('high_school', 'associate', 'bachelor', 'master', 'doctorate', 'prefer_not_to_say')),
  add column if not exists occupation text not null default ''
    check (char_length(occupation) <= 60),
  add column if not exists relationship_status text[] not null default '{}'
    check (public.p3_tags_ok(relationship_status) or array_length(relationship_status, 1) is null),
  add column if not exists wants_kids text
    check (wants_kids in ('yes', 'maybe', 'no', 'undecided')),
  add column if not exists gender_preference text[] not null default '{}',
  -- 自定义标签：用户自己打的兴趣/性格标签，注册引导时就要填
  add column if not exists tags text[] not null default '{}'
    check (public.p3_tags_ok(tags)),
  add column if not exists onboarding_completed boolean not null default false,
  add column if not exists created_at timestamptz not null default now();

-- 出生日期合理性：不允许未来日期，也不允许 18 岁以下
alter table public.p1_profiles
  drop constraint if exists p1_profiles_birth_date_ok;
alter table public.p1_profiles
  add constraint p1_profiles_birth_date_ok
  check (birth_date is null or (birth_date <= current_date and birth_date <= current_date - interval '18 years'));

-- 性别与性取向取值白名单
alter table public.p1_profiles drop constraint if exists p1_profiles_gender_preference_ok;
alter table public.p1_profiles
  add constraint p1_profiles_gender_preference_ok
  check (gender_preference <@ array['female', 'male', 'nonbinary', 'undisclosed']::text[]);

alter table public.p1_profiles drop constraint if exists p1_profiles_relationship_status_ok;
alter table public.p1_profiles
  add constraint p1_profiles_relationship_status_ok
  check (relationship_status <@ array['casual', 'short_term', 'long_term', 'marriage', 'open']::text[]);

-- updated_at 由触发器维护，不再信任客户端传值（旧 saveProfile 是客户端传 updated_at，不可作审计时间）
create or replace function public.p3_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists p1_profiles_touch on public.p1_profiles;
create trigger p1_profiles_touch
  before update on public.p1_profiles
  for each row execute function public.p3_touch_updated_at();

-- ---------- 3. 照片元数据表 ----------
create table if not exists public.profile_photos (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  storage_path text not null,
  display_name text not null default '' check (char_length(display_name) <= 120),
  content_type text not null default '',
  size_bytes bigint not null default 0 check (size_bytes >= 0 and size_bytes <= 10485760),
  sort_order integer not null default 0,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  unique (user_id, storage_path)
);

create index if not exists profile_photos_user_idx
  on public.profile_photos (user_id, sort_order, created_at);

-- 每人最多一张首图：用部分唯一索引硬保证，不靠前端自觉
create unique index if not exists profile_photos_one_primary
  on public.profile_photos (user_id) where is_primary;

alter table public.profile_photos enable row level security;
revoke all on public.profile_photos from public, anon, authenticated;
grant select, insert, update, delete on public.profile_photos to authenticated;

create policy profile_photos_select_own on public.profile_photos
  for select to authenticated using ((select auth.uid()) = user_id);
create policy profile_photos_insert_own on public.profile_photos
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy profile_photos_update_own on public.profile_photos
  for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy profile_photos_delete_own on public.profile_photos
  for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------- 4. 分身知识问答表（补齐 app.js 调用的 KB.addQA） ----------
create table if not exists public.kb_qa (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  question text not null check (char_length(question) between 1 and 200),
  answer text not null check (char_length(answer) between 1 and 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, question)
);

create index if not exists kb_qa_user_idx on public.kb_qa (user_id, created_at desc);

alter table public.kb_qa enable row level security;
revoke all on public.kb_qa from public, anon, authenticated;
grant select, insert, update, delete on public.kb_qa to authenticated;

create policy kb_qa_select_own on public.kb_qa
  for select to authenticated using ((select auth.uid()) = user_id);
create policy kb_qa_insert_own on public.kb_qa
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy kb_qa_update_own on public.kb_qa
  for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy kb_qa_delete_own on public.kb_qa
  for delete to authenticated using ((select auth.uid()) = user_id);

drop trigger if exists kb_qa_touch on public.kb_qa;
create trigger kb_qa_touch
  before update on public.kb_qa
  for each row execute function public.p3_touch_updated_at();

-- ---------- 5. 照片存储桶（私有，仅本人可读写） ----------
-- 私有桶 + 签名 URL：照片不公开，匹配后对方才能看（对方读取策略留到匹配链路再建，不在这里放开）。
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'photos', 'photos', false, 10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do nothing;

-- 路径约定：photos/{auth.uid()}/{uuid}.{ext}，第一段目录必须是本人 uid
create policy photos_select_own on storage.objects
  for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy photos_insert_own on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy photos_update_own on storage.objects
  for update to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy photos_delete_own on storage.objects
  for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

commit;
