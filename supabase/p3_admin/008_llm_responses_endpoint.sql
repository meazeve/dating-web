begin;

do $$
declare
  v_constraint text;
begin
  select c.conname into v_constraint
    from pg_constraint c
    where c.conrelid = 'public.llm_usage'::regclass
      and c.contype = 'c'
      and c.conname = 'llm_usage_endpoint_check'
    limit 1;

  if v_constraint is not null then
    execute format('alter table public.llm_usage drop constraint %I', v_constraint);
  end if;
end
$$;

alter table public.llm_usage
  add constraint llm_usage_endpoint_check
  check (endpoint in ('chat/completions', 'responses', 'embeddings'));

commit;
