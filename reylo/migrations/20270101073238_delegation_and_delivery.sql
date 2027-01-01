create table delegation_policies (
  workspace_id uuid not null,
  project_id uuid,
  item_id uuid,
  revision integer not null,
  ceiling integer,
  default_mode integer,
  constraint delegation_policies_ceiling_check check (ceiling between 0 and 4),
  constraint delegation_policies_check check (default_mode between 0 and ceiling),
  constraint delegation_policies_check1 check (project_id is null or item_id is null),
  constraint delegation_policies_check2 check (item_id is not null or ceiling is not null),
  constraint delegation_policies_check3 check ((project_id is null) = (default_mode is null)),
  constraint delegation_policies_revision_check check (revision > 0),
  constraint delegation_policies_workspace_id_project_id_item_id_key unique nulls not distinct (workspace_id, project_id, item_id)
);
create table delivery_revocations (
  agreement_id uuid not null,
  revoked_at timestamp with time zone default clock_timestamp() not null,
  constraint delivery_revocations_pkey primary key (agreement_id)
);
create table publication_approvals (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  candidate_id uuid not null,
  round_id uuid not null,
  author_id uuid not null,
  target text not null,
  digest text not null,
  generation integer not null,
  expires_at timestamp with time zone not null,
  created_at timestamp with time zone default clock_timestamp() not null,
  status text default 'pending' not null,
  constraint publication_approvals_status_check check (status in ('pending', 'unknown', 'success', 'failed', 'revoked')),
  constraint publication_approvals_pkey primary key (id),
  constraint publication_approvals_workspace_id_id_key unique (workspace_id, id)
);
create table publication_receipts (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  approval_id uuid not null,
  author_id uuid not null,
  identifier text not null,
  evidence text not null,
  outcome text not null,
  reconciled boolean not null,
  created_at timestamp with time zone default clock_timestamp() not null,
  constraint publication_receipts_outcome_check check (outcome in ('success', 'failed', 'unknown')),
  constraint publication_receipts_pkey primary key (id)
);
create table quality_exceptions (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  agreement_id uuid not null,
  candidate_id uuid not null,
  condition_id uuid not null,
  condition_revision integer not null,
  evidence_id uuid not null,
  author_id uuid not null,
  reason text not null,
  follow_up text not null,
  generation integer not null,
  expires_at timestamp with time zone not null,
  created_at timestamp with time zone default clock_timestamp() not null,
  constraint quality_exceptions_pkey primary key (id),
  constraint quality_exceptions_evidence_id_id_key unique (evidence_id, id),
  constraint quality_exceptions_evidence_id_key unique (evidence_id)
);
alter table conditions add column policy jsonb default '{}' not null;
alter table evidence add column delegated_run_id uuid;
alter table handoffs add column delivered_id uuid;
alter table handoffs add column published_id uuid;
alter table round_evidence add column exception_id uuid;
alter table conditions add constraint conditions_policy_check check (jsonb_typeof(policy) = 'object') not valid;
alter table delegation_policies add constraint delegation_policies_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table delegation_policies add constraint delegation_policies_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table delegation_policies add constraint delegation_policies_workspace_id_project_id_fkey foreign key (workspace_id, project_id) references projects(workspace_id, id);
alter table delivery_revocations add constraint delivery_revocations_agreement_id_fkey foreign key (agreement_id) references agreements(id);
alter table evidence add constraint evidence_delegated_run_id_fkey foreign key (delegated_run_id) references execution_runs(id) not valid;
alter table handoffs add constraint handoffs_item_id_delivered_id_fkey foreign key (item_id, delivered_id) references candidates(item_id, id) not valid;
alter table handoffs add constraint handoffs_item_id_published_id_fkey foreign key (item_id, published_id) references candidates(item_id, id) not valid;
alter table publication_approvals add constraint publication_approvals_item_id_round_id_fkey foreign key (item_id, round_id) references review_rounds(item_id, id);
alter table publication_approvals add constraint publication_approvals_round_id_candidate_id_fkey foreign key (round_id, candidate_id) references review_rounds(id, candidate_id);
alter table publication_approvals add constraint publication_approvals_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table publication_approvals add constraint publication_approvals_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table publication_receipts add constraint publication_receipts_workspace_id_approval_id_fkey foreign key (workspace_id, approval_id) references publication_approvals(workspace_id, id);
alter table publication_receipts add constraint publication_receipts_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table quality_exceptions add constraint quality_exceptions_agreement_id_candidate_id_fkey foreign key (agreement_id, candidate_id) references candidates(agreement_id, id);
alter table quality_exceptions add constraint quality_exceptions_agreement_id_condition_id_condition_rev_fkey foreign key (agreement_id, condition_id, condition_revision) references conditions(agreement_id, id, revision);
alter table quality_exceptions add constraint quality_exceptions_candidate_id_condition_id_evidence_id_fkey foreign key (candidate_id, condition_id, evidence_id) references evidence(candidate_id, condition_id, id);
alter table quality_exceptions add constraint quality_exceptions_item_id_agreement_id_fkey foreign key (item_id, agreement_id) references agreements(item_id, id);
alter table quality_exceptions add constraint quality_exceptions_workspace_id_author_id_fkey foreign key (workspace_id, author_id) references members(workspace_id, user_id);
alter table quality_exceptions add constraint quality_exceptions_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table round_evidence add constraint round_evidence_evidence_id_exception_id_fkey foreign key (evidence_id, exception_id) references quality_exceptions(evidence_id, id) not valid;
create index item_exceptions on quality_exceptions(item_id,id);
create index item_publications on publication_approvals(item_id,id);
create unique index pending_publication on publication_approvals(item_id) where status in ('pending','unknown');
create unique index publication_final on publication_receipts(approval_id) where outcome<>'unknown';
create unique index publication_unknown on publication_receipts(approval_id) where outcome='unknown';
