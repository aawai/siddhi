alter table search_entries drop constraint search_entries_check2;
alter table search_entries drop constraint search_entries_decision_id_fkey;
alter table search_entries add column question_id uuid;
