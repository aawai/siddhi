do $$
begin
  if exists (select 1 from model_exits where not (event in ('enabled', 'disabled', 'permitted', 'dispatched', 'cancelled', 'refused'))) then
    raise exception 'existing rows in model_exits violate check constraint "model_exits_event_check"'
      using errcode = 'check_violation', schema = 'public', table = 'model_exits', constraint = 'model_exits_event_check';
  end if;
end $$;
alter table model_exits drop constraint model_exits_event_check;
alter table model_exits add constraint model_exits_event_check check (event in ('enabled', 'disabled', 'permitted', 'dispatched', 'cancelled', 'refused')) not valid;
