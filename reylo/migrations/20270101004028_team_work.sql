create table alternatives (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  author_id uuid not null,
  title text not null,
  body text not null,
  created_at timestamp with time zone default now() not null,
  constraint alternatives_pkey primary key (id),
  constraint alternatives_item_id_id_key unique (item_id, id)
);
create table attachments (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  document_id uuid,
  item_id uuid,
  owner_id uuid not null,
  name text not null,
  mime text not null,
  bytes bigint not null,
  received bigint default 0 not null,
  generation integer not null,
  expected_digest text,
  digest text,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null,
  completed_at timestamp with time zone,
  cancelled_at timestamp with time zone,
  constraint attachments_bytes_check check (bytes > 0),
  constraint attachments_check check (received between 0 and bytes),
  constraint attachments_check1 check ((document_id is null) <> (item_id is null)),
  constraint attachments_check2 check ((digest is null) = (completed_at is null)),
  constraint attachments_check3 check (digest is null or (received = bytes and cancelled_at is null and (expected_digest is null or expected_digest = digest))),
  constraint attachments_expected_digest_check check (expected_digest ~ '^[0-9a-f]{64}$'),
  constraint attachments_generation_check check (generation > 0),
  constraint attachments_pkey primary key (id),
  constraint attachments_document_id_id_key unique (document_id, id),
  constraint attachments_item_id_id_key unique (item_id, id)
);
create table backup_schedule (
  singleton boolean default true not null,
  interval_minutes integer not null,
  next_at timestamp with time zone not null,
  last_error text,
  last_at timestamp with time zone,
  constraint backup_schedule_interval_minutes_check check (interval_minutes between 1 and 10080),
  constraint backup_schedule_singleton_check check (singleton),
  constraint backup_schedule_pkey primary key (singleton)
);
create table candidate_materials (
  item_id uuid not null,
  candidate_id uuid not null,
  attachment_id uuid not null,
  constraint candidate_materials_pkey primary key (candidate_id, attachment_id)
);
create table choices (
  workspace_id uuid not null,
  item_id uuid not null,
  item_revision integer not null,
  alternative_id uuid not null,
  decider_id uuid not null,
  reason text not null,
  created_at timestamp with time zone default now() not null,
  constraint choices_item_revision_check check (item_revision > 0),
  constraint choices_pkey primary key (item_id, item_revision)
);
create table clause_assessments (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  agreement_id uuid not null,
  condition_id uuid not null,
  clause_id uuid not null,
  document_id uuid not null,
  old_revision integer not null,
  new_revision integer not null,
  applicant_id uuid not null,
  decider_id uuid not null,
  difference jsonb not null,
  reason text not null,
  approved boolean,
  decision_reason text,
  decided_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  constraint clause_assessments_check check (new_revision > old_revision),
  constraint clause_assessments_check1 check ((approved is null) = (decided_at is null) and (approved is null) = (decision_reason is null)),
  constraint clause_assessments_pkey primary key (id)
);
create table clauses (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  document_id uuid not null,
  revision integer not null,
  block_id uuid not null,
  decider_id uuid not null,
  author_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint clauses_pkey primary key (id),
  constraint clauses_id_document_id_revision_key unique (id, document_id, revision),
  constraint clauses_workspace_id_id_key unique (workspace_id, id)
);
create table condition_clauses (
  workspace_id uuid not null,
  item_id uuid not null,
  agreement_id uuid not null,
  condition_id uuid not null,
  clause_id uuid not null,
  constraint condition_clauses_pkey primary key (agreement_id, condition_id, clause_id)
);
create table document_attachments (
  document_id uuid not null,
  revision integer not null,
  attachment_id uuid not null,
  constraint document_attachments_pkey primary key (document_id, revision, attachment_id)
);
create table handoffs (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  item_revision integer not null,
  from_id uuid not null,
  to_id uuid not null,
  issuer_id uuid not null,
  agreement_id uuid,
  candidate_id uuid,
  accepted_id uuid,
  progress text not null,
  blockers text not null,
  next_step text not null,
  created_at timestamp with time zone default now() not null,
  constraint handoffs_check check (from_id <> to_id),
  constraint handoffs_item_revision_check check (item_revision > 0),
  constraint handoffs_pkey primary key (id),
  constraint handoffs_item_id_item_revision_key unique (item_id, item_revision)
);
create table import_entries (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  source_id uuid not null,
  item_id uuid,
  external_id text not null,
  snapshot text not null,
  digest text not null,
  state text not null,
  evidence jsonb default '[]' not null,
  constraint import_entries_digest_check check (digest ~ '^[0-9a-f]{64}$'),
  constraint import_entries_evidence_check check (jsonb_typeof(evidence) = 'array'),
  constraint import_entries_state_check check (state in ('open', 'clarified', 'stale', 'withdrawn', 'applied', 'unverified')),
  constraint import_entries_pkey primary key (id),
  constraint import_entries_source_id_external_id_key unique (source_id, external_id)
);
create table import_sources (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  document_id uuid not null,
  revision integer not null,
  source text not null,
  external_id text not null,
  source_revision text not null,
  author_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint import_sources_source_check check (source in ('searcher', 'spec-clarify')),
  constraint import_sources_pkey primary key (id),
  constraint import_sources_document_id_revision_key unique (document_id, revision),
  constraint import_sources_workspace_id_id_key unique (workspace_id, id)
);
create table inbox_events (
  seq bigint generated always as identity not null,
  outbox_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint inbox_events_pkey primary key (seq),
  constraint inbox_events_outbox_id_key unique (outbox_id)
);
create table inbox_reads (
  user_id uuid not null,
  seq bigint not null,
  read_at timestamp with time zone default now() not null,
  constraint inbox_reads_pkey primary key (user_id, seq)
);
create table item_comments (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  parent_id uuid,
  anchor_id uuid,
  candidate_id uuid,
  location text default '' not null,
  mentions uuid[] default '{}' not null,
  author_id uuid not null,
  body text not null,
  created_at timestamp with time zone default now() not null,
  constraint item_comments_pkey primary key (id),
  constraint item_comments_item_id_id_key unique (item_id, id)
);
create table item_edges (
  workspace_id uuid not null,
  item_id uuid not null,
  target_id uuid not null,
  relation text not null,
  required boolean not null,
  author_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint item_edges_check check (item_id <> target_id),
  constraint item_edges_relation_check check (relation in ('child', 'requires')),
  constraint item_edges_pkey primary key (item_id, target_id)
);
create table item_follows (
  workspace_id uuid not null,
  item_id uuid not null,
  user_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint item_follows_pkey primary key (user_id, item_id)
);
create table milestones (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  project_id uuid,
  name text not null,
  due_at date,
  author_id uuid not null,
  created_at timestamp with time zone default now() not null,
  constraint milestones_pkey primary key (id),
  constraint milestones_workspace_id_id_key unique (workspace_id, id)
);
create table question_reviews (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  question_id uuid not null,
  item_revision integer not null,
  decision_id uuid,
  author_id uuid not null,
  action text not null,
  reason text not null,
  created_at timestamp with time zone default now() not null,
  constraint question_reviews_action_check check (action in ('reopen', 'maintain', 'conflict', 'resolved')),
  constraint question_reviews_item_revision_check check (item_revision > 0),
  constraint question_reviews_pkey primary key (id),
  constraint question_reviews_question_id_item_revision_key unique (question_id, item_revision)
);
create table recent_visits (
  workspace_id uuid not null,
  user_id uuid not null,
  item_id uuid,
  document_id uuid,
  visited_at timestamp with time zone default now() not null,
  constraint recent_visits_check check ((item_id is null) <> (document_id is null)),
  constraint recent_visits_user_id_item_id_document_id_key unique nulls not distinct (user_id, item_id, document_id)
);
create table search_entries (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  document_id uuid,
  item_id uuid,
  decision_id uuid,
  revision integer not null,
  block_id uuid,
  part integer not null,
  plain_text text not null,
  terms tsvector not null,
  constraint search_entries_check check ((document_id is null) <> (item_id is null)),
  constraint search_entries_check1 check (decision_id is null or item_id is not null),
  constraint search_entries_check2 check (block_id is null or document_id is not null),
  constraint search_entries_part_check check (part >= 0),
  constraint search_entries_revision_check check (revision > 0),
  constraint search_entries_pkey primary key (id)
);
create table storage_objects (
  digest text not null,
  bytes bigint not null,
  created_at timestamp with time zone default now() not null,
  constraint storage_objects_bytes_check check (bytes > 0),
  constraint storage_objects_digest_check check (digest ~ '^[0-9a-f]{64}$'),
  constraint storage_objects_pkey primary key (digest),
  constraint storage_objects_digest_bytes_key unique (digest, bytes)
);
alter table items add column archived_at timestamp with time zone;
alter table items add column due_at date;
alter table items add column milestone_id uuid;
alter table items add column planned_release text default '' not null;
alter table items add column priority smallint default 0 not null;
alter table items add column tags text[] default '{}' not null;
alter table workspaces add column storage_quota bigint default 5368709120 not null;
alter table alternatives add constraint alternatives_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table alternatives add constraint alternatives_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table attachments add constraint attachments_digest_bytes_fkey foreign key (digest, bytes) references storage_objects(digest, bytes);
alter table attachments add constraint attachments_workspace_id_document_id_fkey foreign key (workspace_id, document_id) references documents(workspace_id, id);
alter table attachments add constraint attachments_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table attachments add constraint attachments_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table attachments add constraint attachments_workspace_id_owner_id_fkey foreign key (workspace_id, owner_id) references members(workspace_id, user_id);
alter table candidate_materials add constraint candidate_materials_item_id_attachment_id_fkey foreign key (item_id, attachment_id) references attachments(item_id, id);
alter table candidate_materials add constraint candidate_materials_item_id_candidate_id_fkey foreign key (item_id, candidate_id) references candidates(item_id, id);
alter table choices add constraint choices_item_id_alternative_id_fkey foreign key (item_id, alternative_id) references alternatives(item_id, id);
alter table choices add constraint choices_workspace_id_decider_id_fkey foreign key (workspace_id, decider_id) references members(workspace_id, user_id);
alter table choices add constraint choices_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table clause_assessments add constraint clause_assessments_agreement_id_condition_id_clause_id_fkey foreign key (agreement_id, condition_id, clause_id) references condition_clauses(agreement_id, condition_id, clause_id);
alter table clause_assessments add constraint clause_assessments_clause_id_document_id_old_revision_fkey foreign key (clause_id, document_id, old_revision) references clauses(id, document_id, revision);
alter table clause_assessments add constraint clause_assessments_document_id_new_revision_fkey foreign key (document_id, new_revision) references document_revisions(document_id, revision);
alter table clause_assessments add constraint clause_assessments_item_id_agreement_id_fkey foreign key (item_id, agreement_id) references agreements(item_id, id);
alter table clause_assessments add constraint clause_assessments_workspace_id_applicant_id_fkey foreign key (workspace_id, applicant_id) references members(workspace_id, user_id);
alter table clause_assessments add constraint clause_assessments_workspace_id_decider_id_fkey foreign key (workspace_id, decider_id) references members(workspace_id, user_id);
alter table clause_assessments add constraint clause_assessments_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table clauses add constraint clauses_document_id_revision_block_id_fkey foreign key (document_id, revision, block_id) references document_blocks(document_id, revision, block_id);
alter table clauses add constraint clauses_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table clauses add constraint clauses_workspace_id_decider_id_fkey foreign key (workspace_id, decider_id) references members(workspace_id, user_id);
alter table clauses add constraint clauses_workspace_id_document_id_fkey foreign key (workspace_id, document_id) references documents(workspace_id, id);
alter table condition_clauses add constraint condition_clauses_agreement_id_condition_id_fkey foreign key (agreement_id, condition_id) references conditions(agreement_id, id);
alter table condition_clauses add constraint condition_clauses_item_id_agreement_id_fkey foreign key (item_id, agreement_id) references agreements(item_id, id);
alter table condition_clauses add constraint condition_clauses_workspace_id_clause_id_fkey foreign key (workspace_id, clause_id) references clauses(workspace_id, id);
alter table condition_clauses add constraint condition_clauses_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table document_attachments add constraint document_attachments_document_id_attachment_id_fkey foreign key (document_id, attachment_id) references attachments(document_id, id);
alter table document_attachments add constraint document_attachments_document_id_revision_fkey foreign key (document_id, revision) references document_revisions(document_id, revision);
alter table handoffs add constraint handoffs_item_id_accepted_id_fkey foreign key (item_id, accepted_id) references candidates(item_id, id);
alter table handoffs add constraint handoffs_item_id_agreement_id_fkey foreign key (item_id, agreement_id) references agreements(item_id, id);
alter table handoffs add constraint handoffs_item_id_candidate_id_fkey foreign key (item_id, candidate_id) references candidates(item_id, id);
alter table handoffs add constraint handoffs_workspace_id_from_id_fkey foreign key (workspace_id, from_id) references members(workspace_id, user_id);
alter table handoffs add constraint handoffs_workspace_id_issuer_id_fkey foreign key (workspace_id, issuer_id) references members(workspace_id, user_id);
alter table handoffs add constraint handoffs_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table handoffs add constraint handoffs_workspace_id_to_id_fkey foreign key (workspace_id, to_id) references members(workspace_id, user_id);
alter table import_entries add constraint import_entries_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table import_entries add constraint import_entries_workspace_id_source_id_fkey foreign key (workspace_id, source_id) references import_sources(workspace_id, id);
alter table import_sources add constraint import_sources_document_id_revision_fkey foreign key (document_id, revision) references document_revisions(document_id, revision);
alter table import_sources add constraint import_sources_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table import_sources add constraint import_sources_workspace_id_document_id_fkey foreign key (workspace_id, document_id) references documents(workspace_id, id);
alter table inbox_events add constraint inbox_events_outbox_id_fkey foreign key (outbox_id) references outbox(id);
alter table inbox_reads add constraint inbox_reads_seq_fkey foreign key (seq) references inbox_events(seq);
alter table inbox_reads add constraint inbox_reads_user_id_fkey foreign key (user_id) references accounts(id);
alter table item_comments add constraint item_comments_item_id_candidate_id_fkey foreign key (item_id, candidate_id) references candidates(item_id, id);
alter table item_comments add constraint item_comments_item_id_parent_id_fkey foreign key (item_id, parent_id) references item_comments(item_id, id);
alter table item_comments add constraint item_comments_workspace_id_anchor_id_fkey foreign key (workspace_id, anchor_id) references anchors(workspace_id, id);
alter table item_comments add constraint item_comments_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table item_comments add constraint item_comments_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table item_edges add constraint item_edges_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table item_edges add constraint item_edges_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table item_edges add constraint item_edges_workspace_id_target_id_fkey foreign key (workspace_id, target_id) references items(workspace_id, id);
alter table item_follows add constraint item_follows_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table item_follows add constraint item_follows_workspace_id_user_id_fkey foreign key (workspace_id, user_id) references members(workspace_id, user_id);
alter table items add constraint items_priority_check check (priority between 0 and 3) not valid;
alter table items add constraint milestone_workspace foreign key (workspace_id, milestone_id) references milestones(workspace_id, id) not valid;
alter table milestones add constraint milestones_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table milestones add constraint milestones_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table milestones add constraint milestones_workspace_id_project_id_fkey foreign key (workspace_id, project_id) references projects(workspace_id, id);
alter table question_reviews add constraint question_reviews_question_id_decision_id_fkey foreign key (question_id, decision_id) references decisions(question_id, id);
alter table question_reviews add constraint question_reviews_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table question_reviews add constraint question_reviews_workspace_id_question_id_fkey foreign key (workspace_id, question_id) references questions(workspace_id, id);
alter table recent_visits add constraint recent_visits_workspace_id_document_id_fkey foreign key (workspace_id, document_id) references documents(workspace_id, id);
alter table recent_visits add constraint recent_visits_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table recent_visits add constraint recent_visits_workspace_id_user_id_fkey foreign key (workspace_id, user_id) references members(workspace_id, user_id);
alter table search_entries add constraint search_entries_decision_id_fkey foreign key (decision_id) references decisions(id);
alter table search_entries add constraint search_entries_document_id_revision_block_id_fkey foreign key (document_id, revision, block_id) references document_blocks(document_id, revision, block_id);
alter table search_entries add constraint search_entries_workspace_id_document_id_fkey foreign key (workspace_id, document_id) references documents(workspace_id, id);
alter table search_entries add constraint search_entries_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table workspaces add constraint workspaces_storage_quota_check check (storage_quota >= 0) not valid;
