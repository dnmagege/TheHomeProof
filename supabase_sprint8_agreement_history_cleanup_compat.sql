-- Keep audit/version history append-only for authenticated users while allowing
-- trusted service-role maintenance, including removal of isolated test fixtures.
create or replace function public.prevent_agreement_history_mutation()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if current_user in ('service_role', 'postgres') then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;
  raise exception 'Agreement history is append-only' using errcode = '55000';
end;
$$;
