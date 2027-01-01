create table revision_scopes (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  agreement_id uuid not null,
  source_id uuid not null,
  item_revision integer not null,
  author_id uuid not null,
  first_line integer,
  last_line integer,
  reason text not null,
  created_at timestamp with time zone default now() not null,
  constraint revision_scopes_check check ((first_line is null and last_line is null) or (first_line is not null and last_line is not null and first_line >= 1 and last_line between first_line and 100000)),
  constraint revision_scopes_item_revision_check check (item_revision > 0),
  constraint revision_scopes_reason_check check (length(reason) > 0),
  constraint revision_scopes_pkey primary key (id),
  constraint revision_scopes_agreement_id_id_key unique (agreement_id, id),
  constraint revision_scopes_item_id_item_revision_key unique (item_id, item_revision)
);
alter table candidates add column revision_scope_id uuid;
alter table publication_approvals add column withdrawn_at timestamp with time zone;
alter table candidates add constraint candidate_revision_scope_ref foreign key (agreement_id, revision_scope_id) references revision_scopes(agreement_id, id) not valid;
alter table publication_approvals add constraint publication_withdrawn_state check (withdrawn_at is null or status in ('unknown', 'revoked')) not valid;
alter table revision_scopes add constraint revision_scopes_agreement_id_source_id_fkey foreign key (agreement_id, source_id) references candidates(agreement_id, id);
alter table revision_scopes add constraint revision_scopes_item_id_agreement_id_fkey foreign key (item_id, agreement_id) references agreements(item_id, id);
alter table revision_scopes add constraint revision_scopes_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table revision_scopes add constraint revision_scopes_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
