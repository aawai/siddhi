do $$
begin
  if exists (select 1 from backups where not (trigger_kind in ('manual', 'migration', 'scheduled'))) then
    raise exception 'existing rows in backups violate check constraint "backups_trigger_kind_check"'
      using errcode = 'check_violation', schema = 'public', table = 'backups', constraint = 'backups_trigger_kind_check';
  end if;
end $$;
alter table backups drop constraint backups_trigger_kind_check;
alter table backups add constraint backups_trigger_kind_check check (trigger_kind in ('manual', 'migration', 'scheduled')) not valid;
