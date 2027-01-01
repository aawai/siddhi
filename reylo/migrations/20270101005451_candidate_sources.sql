create table candidate_sources (
  workspace_id uuid not null,
  item_id uuid not null,
  candidate_id uuid not null,
  ordinal integer not null,
  document_id uuid,
  revision integer,
  url text,
  version text,
  constraint candidate_sources_check check ((document_id is null) <> (url is null)),
  constraint candidate_sources_check1 check ((document_id is null) = (revision is null)),
  constraint candidate_sources_check2 check ((url is null) = (version is null)),
  constraint candidate_sources_ordinal_check check (ordinal >= 0),
  constraint candidate_sources_pkey primary key (candidate_id, ordinal)
);
alter table candidate_sources add constraint candidate_sources_document_id_revision_fkey foreign key (document_id, revision) references document_revisions(document_id, revision);
alter table candidate_sources add constraint candidate_sources_item_id_candidate_id_fkey foreign key (item_id, candidate_id) references candidates(item_id, id);
alter table candidate_sources add constraint candidate_sources_workspace_id_document_id_fkey foreign key (workspace_id, document_id) references documents(workspace_id, id);
alter table candidate_sources add constraint candidate_sources_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
