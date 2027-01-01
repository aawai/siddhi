do $$
begin
  if exists (select 1 from review_rounds where not (jsonb_typeof(dependency_snapshot) = 'array')) then
    raise exception 'existing rows in review_rounds violate check constraint "review_rounds_dependency_snapshot_check"'
      using errcode = 'check_violation', schema = 'public', table = 'review_rounds', constraint = 'review_rounds_dependency_snapshot_check';
  end if;
end $$;
alter table questions add constraint questions_item_id_id_key unique using index questions_item_id_id_key;
alter table item_comments add constraint item_comments_item_id_question_id_fkey foreign key (item_id, question_id) references questions(item_id, id) not valid;
alter table review_rounds add constraint review_rounds_dependency_snapshot_check check (jsonb_typeof(dependency_snapshot) = 'array') not valid;
