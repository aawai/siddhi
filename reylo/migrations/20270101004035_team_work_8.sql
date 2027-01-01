create index item_search on search_entries(item_id);
create unique index outstanding_assessment on clause_assessments(agreement_id,condition_id,clause_id,new_revision) where approved is distinct from false;
