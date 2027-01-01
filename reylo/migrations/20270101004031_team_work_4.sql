create index attached_object on attachments(digest) where digest is not null;
create index attachment_quota on attachments(workspace_id) where cancelled_at is null;
create index clause_impact on condition_clauses(clause_id,item_id);
create index document_clauses on clauses(document_id,block_id);
create index document_search on search_entries(document_id,revision);
