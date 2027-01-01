do $$
begin
  if exists (select 1 from git_events where not (source in ('manual', 'github', 'hosted'))) then
    raise exception 'existing rows in git_events violate check constraint "git_events_source_check"'
      using errcode = 'check_violation', schema = 'public', table = 'git_events', constraint = 'git_events_source_check';
  end if;
end $$;
alter table git_events drop constraint git_events_source_check;
alter table git_events add constraint git_events_source_check check (source in ('manual', 'github', 'hosted')) not valid;
