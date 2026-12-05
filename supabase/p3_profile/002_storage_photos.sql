-- P3 照片库依赖的 Supabase Storage 资产：photos 私有桶 + owner 四条策略
-- 依赖：storage schema（Supabase 实例自带 buckets/objects/foldername）。
-- 背景：库迁移只搬运了 public/private schema 与 auth 数据，storage 桶和桶内策略属于「资产层」，
--       新实例上不存在，导致前端 KB.uploadFiles 直接报 Bucket not found。
-- 权威来源：东京实例 storage.buckets / pg_policies 的实际定义，本文件按原样复刻，不额外放宽。
-- 幂等：桶用 on conflict do nothing；策略先 drop if exists 再建，可重复执行。
begin;

-- ---------- 1. photos 私有桶 ----------
-- file_size_limit 与 allowed_mime_types 必须和 web/cloud.js 的 MAX_PHOTO_BYTES /
-- real-flow.js、profile-form.js 的 accept 列表保持一致，否则前端放行、服务端拒绝。
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'photos',
  'photos',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do nothing;

-- ---------- 2. 桶内对象策略：只允许本人读写自己 uid/ 目录下的对象 ----------
-- 对象名规范为 `${uid}/${uuid}.${ext}`（见 cloud.js uploadFiles），
-- 因此用 storage.foldername(name)[1] = auth.uid() 判定归属，bucket_id 再锁死到 photos。
drop policy if exists photos_select_own on storage.objects;
drop policy if exists photos_insert_own on storage.objects;
drop policy if exists photos_update_own on storage.objects;
drop policy if exists photos_delete_own on storage.objects;

create policy photos_select_own on storage.objects
  for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid()::text));

create policy photos_insert_own on storage.objects
  for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid()::text));

create policy photos_update_own on storage.objects
  for update to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid()::text))
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid()::text));

create policy photos_delete_own on storage.objects
  for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid()::text));

-- ---------- 3. 结果自检（执行后应返回桶 1 行、策略 4 条）----------
select 'bucket='||count(*)::text from storage.buckets where name = 'photos';
select 'policies='||count(*)::text from pg_policies where schemaname = 'storage' and tablename = 'objects';

commit;

notify pgrst, 'reload schema';
