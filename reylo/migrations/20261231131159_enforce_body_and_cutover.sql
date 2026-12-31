do $$
begin
  if exists (select 1 from document_revisions where not (jsonb_typeof(body) = 'object' and body ->> 'type' = 'doc' is true)) then
    raise exception 'existing rows in document_revisions violate check constraint "document_revisions_body_check"'
      using errcode = 'check_violation', schema = 'public', table = 'document_revisions', constraint = 'document_revisions_body_check';
  end if;
end $$;
alter table document_revisions drop constraint document_revisions_body_check;
alter table recoveries alter column switch_at drop default;
alter table recoveries alter column switch_at drop not null;
alter table document_revisions add constraint document_revisions_body_check check (jsonb_typeof(body) = 'object' and body ->> 'type' = 'doc' is true) not valid;
