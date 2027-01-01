do $$
begin
  if exists (select 1 from search_entries where not ((question_id is null) = (decision_id is null))) then
    raise exception 'existing rows in search_entries violate check constraint "search_entries_check2"'
      using errcode = 'check_violation', schema = 'public', table = 'search_entries', constraint = 'search_entries_check2';
  end if;
end $$;
do $$
begin
  if exists (select 1 from search_entries where not (block_id is null or document_id is not null)) then
    raise exception 'existing rows in search_entries violate check constraint "search_entries_check3"'
      using errcode = 'check_violation', schema = 'public', table = 'search_entries', constraint = 'search_entries_check3';
  end if;
end $$;
alter table questions add constraint item_question_owner unique using index item_question_owner;
alter table search_entries add constraint search_entries_check2 check ((question_id is null) = (decision_id is null)) not valid;
alter table search_entries add constraint search_entries_check3 check (block_id is null or document_id is not null) not valid;
alter table search_entries add constraint search_entries_document_id_revision_fkey foreign key (document_id, revision) references document_revisions(document_id, revision) not valid;
alter table search_entries add constraint search_entries_item_id_question_id_fkey foreign key (item_id, question_id) references questions(item_id, id) not valid;
alter table search_entries add constraint search_entries_question_id_decision_id_fkey foreign key (question_id, decision_id) references decisions(question_id, id) not valid;
