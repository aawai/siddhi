create table accounts (
  id uuid default uuidv7() not null,
  handle text not null,
  password_hash text not null,
  local_owner boolean default false not null,
  disabled_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  constraint accounts_pkey primary key (id),
  constraint accounts_handle_key unique (handle)
);
create table agreements (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  version integer not null,
  status text not null,
  snapshot jsonb not null,
  acceptor_id uuid not null,
  author_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint agreements_snapshot_check check (jsonb_typeof(snapshot) = 'object'),
  constraint agreements_status_check check (status in ('draft', 'pending', 'active', 'superseded')),
  constraint agreements_version_check check (version >= 1),
  constraint agreements_pkey primary key (id),
  constraint agreements_item_id_id_key unique (item_id, id),
  constraint agreements_item_id_version_key unique (item_id, version)
);
create table anchors (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  document_id uuid not null,
  revision integer not null,
  block_id uuid not null,
  start_offset integer not null,
  end_offset integer not null,
  quote text not null,
  context_hash text not null,
  constraint anchors_check check (end_offset > start_offset),
  constraint anchors_start_offset_check check (start_offset >= 0),
  constraint anchors_pkey primary key (id),
  constraint anchors_workspace_id_id_key unique (workspace_id, id)
);
create table answers (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  question_id uuid not null,
  body text not null,
  author_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint answers_pkey primary key (id)
);
create table audit (
  id uuid default uuidv7() not null,
  workspace_id uuid,
  actor_id uuid,
  command text not null,
  operation_id uuid,
  resource_id uuid,
  details jsonb default '{}'::jsonb not null,
  created_at timestamp with time zone default now() not null,
  constraint audit_pkey primary key (id)
);
create table backups (
  id uuid default uuidv7() not null,
  installation_id uuid not null,
  generation integer not null,
  trigger_kind text not null,
  state text not null,
  checksum text,
  created_at timestamp with time zone default now() not null,
  finished_at timestamp with time zone,
  error_code text,
  constraint backups_check check (state <> 'verified' or (checksum is not null and finished_at is not null)),
  constraint backups_generation_check check (generation > 0),
  constraint backups_state_check check (state in ('creating', 'verified', 'failed')),
  constraint backups_trigger_kind_check check (trigger_kind in ('manual', 'migration')),
  constraint backups_pkey primary key (id)
);
create table candidates (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  agreement_id uuid not null,
  version integer not null,
  parent_id uuid,
  author_id uuid not null,
  body text not null,
  digest text not null,
  status text not null,
  created_at timestamp with time zone default now() not null,
  constraint candidates_status_check check (status in ('submitted', 'review', 'returned', 'accepted', 'abandoned')),
  constraint candidates_version_check check (version >= 1),
  constraint candidates_pkey primary key (id),
  constraint candidates_agreement_id_id_key unique (agreement_id, id),
  constraint candidates_item_id_id_key unique (item_id, id),
  constraint candidates_item_id_version_key unique (item_id, version)
);
create table conditions (
  agreement_id uuid not null,
  id uuid default uuidv7() not null,
  revision integer default 1 not null,
  ordinal integer not null,
  body text not null,
  required boolean default true not null,
  constraint conditions_ordinal_check check (ordinal >= 0),
  constraint conditions_revision_check check (revision >= 1),
  constraint conditions_pkey primary key (agreement_id, id),
  constraint conditions_agreement_id_id_revision_key unique (agreement_id, id, revision),
  constraint conditions_agreement_id_ordinal_key unique (agreement_id, ordinal)
);
create table decisions (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  question_id uuid not null,
  predecessor_id uuid,
  body text not null,
  author_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint decisions_pkey primary key (id),
  constraint decisions_question_id_id_key unique (question_id, id),
  constraint decisions_question_id_predecessor_id_key unique nulls not distinct (question_id, predecessor_id)
);
create table document_blocks (
  document_id uuid not null,
  revision integer not null,
  block_id uuid not null,
  ordinal integer not null,
  plain_text text not null,
  constraint document_blocks_ordinal_check check (ordinal >= 0),
  constraint document_blocks_pkey primary key (document_id, revision, block_id),
  constraint document_blocks_document_id_revision_ordinal_key unique (document_id, revision, ordinal)
);
create table document_revisions (
  workspace_id uuid not null,
  document_id uuid not null,
  revision integer not null,
  title text not null,
  body jsonb not null,
  digest text not null,
  author_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint document_revisions_body_check check (jsonb_typeof(body) = 'object' and body ->> 'type' = 'doc'),
  constraint document_revisions_revision_check check (revision >= 1),
  constraint document_revisions_pkey primary key (document_id, revision)
);
create table documents (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  project_id uuid,
  author_id uuid not null,
  private boolean default false not null,
  revision integer default 1 not null,
  updated_at timestamp with time zone default now() not null,
  constraint documents_revision_check check (revision >= 1),
  constraint documents_pkey primary key (id),
  constraint documents_workspace_id_id_key unique (workspace_id, id)
);
create table evidence (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  agreement_id uuid not null,
  candidate_id uuid not null,
  condition_id uuid not null,
  condition_revision integer not null,
  author_id uuid not null,
  verdict text not null,
  body text not null,
  created_at timestamp with time zone default now() not null,
  constraint evidence_verdict_check check (verdict in ('pass', 'fail', 'review')),
  constraint evidence_pkey primary key (id),
  constraint evidence_candidate_id_condition_id_id_key unique (candidate_id, condition_id, id)
);
create table invitations (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  project_id uuid,
  token_hash text not null,
  generation integer not null,
  issuer_id uuid not null,
  expires_at timestamp with time zone not null,
  used_by uuid,
  revoked_at timestamp with time zone,
  constraint invitations_generation_check check (generation > 0),
  constraint invitations_pkey primary key (id),
  constraint invitations_token_hash_key unique (token_hash)
);
create table items (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  project_id uuid,
  owner_id uuid not null,
  assignee_id uuid,
  title text not null,
  description text default '' not null,
  private boolean default false not null,
  kind text not null,
  status text default 'pending' not null,
  revision integer default 1 not null,
  anchor_id uuid,
  agreement_id uuid,
  candidate_id uuid,
  accepted_id uuid,
  delivered_id uuid,
  published_id uuid,
  round_id uuid,
  updated_at timestamp with time zone default now() not null,
  constraint items_check check (status <> 'review' or (agreement_id is not null and candidate_id is not null and round_id is not null)),
  constraint items_check1 check (status <> 'done' or (accepted_id is not null and delivered_id is not null and round_id is not null)),
  constraint items_kind_check check (kind in ('quick', 'standard')),
  constraint items_revision_check check (revision >= 1),
  constraint items_status_check check (status in ('pending', 'working', 'review', 'done', 'cancelled')),
  constraint items_pkey primary key (id),
  constraint items_workspace_id_id_key unique (workspace_id, id)
);
create table members (
  workspace_id uuid not null,
  user_id uuid not null,
  role text not null,
  active boolean default true not null,
  constraint members_role_check check (role in ('owner', 'member')),
  constraint members_pkey primary key (workspace_id, user_id)
);
create table outbox (
  id uuid default uuidv7() not null,
  audit_id uuid not null,
  generation integer not null,
  dispatched_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  constraint outbox_generation_check check (generation > 0),
  constraint outbox_pkey primary key (id),
  constraint outbox_audit_id_key unique (audit_id)
);
create table project_members (
  workspace_id uuid not null,
  project_id uuid not null,
  user_id uuid not null,
  constraint project_members_pkey primary key (project_id, user_id)
);
create table projects (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  name text not null,
  private boolean not null,
  owner_id uuid not null,
  archived_at timestamp with time zone,
  constraint projects_pkey primary key (id),
  constraint projects_workspace_id_id_key unique (workspace_id, id)
);
create table questions (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  author_id uuid not null,
  respondent_id uuid not null,
  body text not null,
  blocking boolean not null,
  created_at timestamp with time zone default now() not null,
  constraint questions_pkey primary key (id),
  constraint questions_workspace_id_id_key unique (workspace_id, id)
);
create table receipts (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  actor_id uuid not null,
  command text not null,
  operation_id uuid not null,
  digest text not null,
  resource_id uuid not null,
  result jsonb not null,
  created_at timestamp with time zone default now() not null,
  constraint receipts_pkey primary key (id),
  constraint receipts_workspace_id_actor_id_command_operation_id_key unique (workspace_id, actor_id, command, operation_id)
);
create table recoveries (
  id uuid default uuidv7() not null,
  installation_id uuid not null,
  generation integer not null,
  backup_id uuid not null,
  backup_at timestamp with time zone not null,
  switch_at timestamp with time zone default now() not null,
  token_hash text,
  token_expires timestamp with time zone,
  completed_at timestamp with time zone,
  reviewed_users uuid[] default '{}' not null,
  constraint recoveries_generation_check check (generation > 1),
  constraint recoveries_pkey primary key (id),
  constraint recoveries_generation_key unique (generation)
);
create table review_rounds (
  id uuid default uuidv7() not null,
  item_id uuid not null,
  agreement_id uuid not null,
  candidate_id uuid not null,
  status text not null,
  created_at timestamp with time zone default now() not null,
  constraint review_rounds_status_check check (status in ('pending', 'signed', 'returned', 'invalidated')),
  constraint review_rounds_pkey primary key (id),
  constraint review_rounds_id_candidate_id_key unique (id, candidate_id),
  constraint review_rounds_item_id_id_key unique (item_id, id)
);
create table round_evidence (
  round_id uuid not null,
  candidate_id uuid not null,
  condition_id uuid not null,
  evidence_id uuid not null,
  constraint round_evidence_pkey primary key (round_id, condition_id)
);
create table sessions (
  id uuid default uuidv7() not null,
  token_hash text not null,
  user_id uuid not null,
  generation integer not null,
  expires_at timestamp with time zone not null,
  constraint sessions_generation_check check (generation > 0),
  constraint sessions_pkey primary key (id),
  constraint sessions_token_hash_key unique (token_hash)
);
create table signatures (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  round_id uuid not null,
  signer_id uuid not null,
  verdict text not null,
  reason text default '' not null,
  created_at timestamp with time zone default now() not null,
  constraint signatures_check check (verdict <> 'returned' or length(trim (both  from reason)) > 0),
  constraint signatures_verdict_check check (verdict in ('accepted', 'returned')),
  constraint signatures_pkey primary key (id),
  constraint signatures_round_id_signer_id_key unique (round_id, signer_id)
);
create table workspaces (
  id uuid default uuidv7() not null,
  name text not null,
  personal_owner uuid,
  created_at timestamp with time zone default now() not null,
  constraint workspaces_pkey primary key (id),
  constraint workspaces_personal_owner_key unique (personal_owner)
);
alter table agreements add constraint agreements_workspace_id_acceptor_id_fkey foreign key (workspace_id, acceptor_id) references members(workspace_id, user_id);
alter table agreements add constraint agreements_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table agreements add constraint agreements_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table anchors add constraint anchors_document_id_revision_block_id_fkey foreign key (document_id, revision, block_id) references document_blocks(document_id, revision, block_id);
alter table anchors add constraint anchors_workspace_id_document_id_fkey foreign key (workspace_id, document_id) references documents(workspace_id, id);
alter table answers add constraint answers_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table answers add constraint answers_workspace_id_question_id_fkey foreign key (workspace_id, question_id) references questions(workspace_id, id);
alter table audit add constraint audit_actor_id_fkey foreign key (actor_id) references accounts(id);
alter table audit add constraint audit_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table backups add constraint backups_installation_id_fkey foreign key (installation_id) references installation(id);
alter table candidates add constraint candidates_item_id_agreement_id_fkey foreign key (item_id, agreement_id) references agreements(item_id, id);
alter table candidates add constraint candidates_item_id_parent_id_fkey foreign key (item_id, parent_id) references candidates(item_id, id);
alter table candidates add constraint candidates_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table candidates add constraint candidates_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table conditions add constraint conditions_agreement_id_fkey foreign key (agreement_id) references agreements(id);
alter table decisions add constraint decisions_question_id_predecessor_id_fkey foreign key (question_id, predecessor_id) references decisions(question_id, id);
alter table decisions add constraint decisions_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table decisions add constraint decisions_workspace_id_question_id_fkey foreign key (workspace_id, question_id) references questions(workspace_id, id);
alter table document_blocks add constraint document_blocks_document_id_revision_fkey foreign key (document_id, revision) references document_revisions(document_id, revision);
alter table document_revisions add constraint document_revisions_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table document_revisions add constraint document_revisions_workspace_id_document_id_fkey foreign key (workspace_id, document_id) references documents(workspace_id, id);
alter table documents add constraint document_head foreign key (id, revision) references document_revisions(document_id, revision) deferrable initially deferred;
alter table documents add constraint documents_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table documents add constraint documents_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table documents add constraint documents_workspace_id_project_id_fkey foreign key (workspace_id, project_id) references projects(workspace_id, id);
alter table evidence add constraint evidence_agreement_id_candidate_id_fkey foreign key (agreement_id, candidate_id) references candidates(agreement_id, id);
alter table evidence add constraint evidence_agreement_id_condition_id_condition_revision_fkey foreign key (agreement_id, condition_id, condition_revision) references conditions(agreement_id, id, revision);
alter table evidence add constraint evidence_item_id_candidate_id_fkey foreign key (item_id, candidate_id) references candidates(item_id, id);
alter table evidence add constraint evidence_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table evidence add constraint evidence_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table invitations add constraint invitations_used_by_fkey foreign key (used_by) references accounts(id);
alter table invitations add constraint invitations_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table invitations add constraint invitations_workspace_id_issuer_id_fkey foreign key (workspace_id, issuer_id) references members(workspace_id, user_id);
alter table invitations add constraint invitations_workspace_id_project_id_fkey foreign key (workspace_id, project_id) references projects(workspace_id, id);
alter table items add constraint accepted_candidate_ref foreign key (id, accepted_id) references candidates(item_id, id);
alter table items add constraint active_agreement_ref foreign key (id, agreement_id) references agreements(item_id, id);
alter table items add constraint current_candidate_ref foreign key (id, candidate_id) references candidates(item_id, id);
alter table items add constraint delivered_candidate_ref foreign key (id, delivered_id) references candidates(item_id, id);
alter table items add constraint items_workspace_id_anchor_id_fkey foreign key (workspace_id, anchor_id) references anchors(workspace_id, id);
alter table items add constraint items_workspace_id_assignee_id_fkey foreign key (workspace_id, assignee_id) references members(workspace_id, user_id);
alter table items add constraint items_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table items add constraint items_workspace_id_owner_id_fkey foreign key (workspace_id, owner_id) references members(workspace_id, user_id);
alter table items add constraint items_workspace_id_project_id_fkey foreign key (workspace_id, project_id) references projects(workspace_id, id);
alter table items add constraint published_candidate_ref foreign key (id, published_id) references candidates(item_id, id);
alter table items add constraint review_round_ref foreign key (id, round_id) references review_rounds(item_id, id);
alter table members add constraint members_user_id_fkey foreign key (user_id) references accounts(id);
alter table members add constraint members_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table outbox add constraint outbox_audit_id_fkey foreign key (audit_id) references audit(id);
alter table project_members add constraint project_members_workspace_id_project_id_fkey foreign key (workspace_id, project_id) references projects(workspace_id, id);
alter table project_members add constraint project_members_workspace_id_user_id_fkey foreign key (workspace_id, user_id) references members(workspace_id, user_id);
alter table projects add constraint projects_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table projects add constraint projects_workspace_id_owner_id_fkey foreign key (workspace_id, owner_id) references members(workspace_id, user_id);
alter table questions add constraint questions_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table questions add constraint questions_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table questions add constraint questions_workspace_id_respondent_id_fkey foreign key (workspace_id, respondent_id) references members(workspace_id, user_id);
alter table receipts add constraint receipts_workspace_id_actor_id_fkey foreign key (workspace_id, actor_id) references members(workspace_id, user_id);
alter table recoveries add constraint recoveries_installation_id_fkey foreign key (installation_id) references installation(id);
alter table review_rounds add constraint review_rounds_agreement_id_candidate_id_fkey foreign key (agreement_id, candidate_id) references candidates(agreement_id, id);
alter table review_rounds add constraint review_rounds_item_id_agreement_id_fkey foreign key (item_id, agreement_id) references agreements(item_id, id);
alter table round_evidence add constraint round_evidence_candidate_id_condition_id_evidence_id_fkey foreign key (candidate_id, condition_id, evidence_id) references evidence(candidate_id, condition_id, id);
alter table round_evidence add constraint round_evidence_round_id_candidate_id_fkey foreign key (round_id, candidate_id) references review_rounds(id, candidate_id);
alter table sessions add constraint sessions_user_id_fkey foreign key (user_id) references accounts(id);
alter table signatures add constraint signatures_item_id_round_id_fkey foreign key (item_id, round_id) references review_rounds(item_id, id);
alter table signatures add constraint signatures_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table signatures add constraint signatures_workspace_id_signer_id_fkey foreign key (workspace_id, signer_id) references members(workspace_id, user_id);
alter table workspaces add constraint workspaces_personal_owner_fkey foreign key (personal_owner) references accounts(id);
create unique index active_agreement on agreements(item_id) where status='active';
create index item_questions on questions(item_id);
create unique index one_local_owner on accounts (local_owner) where local_owner;
create unique index pending_round on review_rounds(item_id) where status='pending';
create unique index proposed_agreement on agreements(item_id) where status in ('draft','pending');
create index question_answers on answers(question_id);
create index resource_history on audit(workspace_id,resource_id,id);
create index user_sessions on sessions(user_id);
create index workspace_documents on documents(workspace_id,updated_at desc,id);
create index workspace_items on items(workspace_id,updated_at desc,id);
