-- 临时探针脚本（验证后删除，不是交付物）
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
create or replace function auth.role() returns text language sql stable as $$
  select nullif(current_setting('request.jwt.claim.role', true), '')::text
$$;
create policy p1_profiles_select_own on public.p1_profiles for select to authenticated
  using ((select auth.uid()) = user_id);
create policy p1_profiles_insert_own on public.p1_profiles for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy p1_profiles_update_own on public.p1_profiles for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
select count(*) as policy_count from pg_policies where tablename = 'p1_profiles';
select has_table_privilege('service_role', 'public.p1_profiles', 'select') as service_role_can_select;
