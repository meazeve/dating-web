-- Only run in a disposable PostgreSQL database prepared with Supabase-like auth roles.
\set ON_ERROR_STOP on
insert into auth.users(id) values ('00000000-0000-0000-0000-000000000001'), ('00000000-0000-0000-0000-000000000002');
insert into public.p1_profiles(user_id,intro) values ('00000000-0000-0000-0000-000000000002','private');
set role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000001',false);
do $$ begin
 if (select count(*) from public.p1_profiles) <> 0 then raise exception 'cross-user read allowed'; end if;
 begin
  insert into public.p1_profiles(user_id,intro) values ('00000000-0000-0000-0000-000000000002','overwrite');
  raise exception 'cross-user insert allowed';
 exception when insufficient_privilege then null; end;
end $$;
insert into public.p1_profiles(user_id,intro) values ('00000000-0000-0000-0000-000000000001','mine');
update public.p1_profiles set intro='changed' where user_id='00000000-0000-0000-0000-000000000001';
do $$ begin
 if (select intro from public.p1_profiles) <> 'changed' then raise exception 'own update failed'; end if;
 update public.p1_profiles set intro='stolen' where user_id='00000000-0000-0000-0000-000000000002';
 if found then raise exception 'cross-user update allowed'; end if;
 begin
  update public.p1_profiles set user_id='00000000-0000-0000-0000-000000000002';
  raise exception 'ownership change allowed';
 exception when insufficient_privilege then null; end;
 begin
  update public.p1_profiles set intro=repeat('x',2001);
  raise exception 'oversize intro allowed';
 exception when check_violation then null; end;
 begin
  update public.p1_profiles set expect=repeat('x',2001);
  raise exception 'oversize expect allowed';
 exception when check_violation then null; end;
 begin
  delete from public.p1_profiles;
  raise exception 'delete allowed';
 exception when insufficient_privilege then null; end;
end $$;
reset role;
set role anon;
do $$ begin
 begin perform count(*) from public.p1_profiles; raise exception 'anonymous read allowed';
 exception when insufficient_privilege then null; end;
end $$;
