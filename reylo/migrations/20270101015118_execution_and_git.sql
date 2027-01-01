create table execution_actions (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  item_id uuid not null,
  actor_id uuid not null,
  candidate_id uuid,
  capability_id uuid not null,
  epoch integer not null,
  plan jsonb not null,
  state text not null,
  revision integer default 1 not null,
  created_at timestamp with time zone default now() not null,
  constraint execution_actions_epoch_check check (epoch > 0),
  constraint execution_actions_revision_check check (revision > 0),
  constraint execution_actions_state_check check (state in ('waiting', 'ready', 'active', 'submitted', 'failed', 'stopping', 'stopped', 'review')),
  constraint execution_actions_pkey primary key (id)
);
create table execution_capabilities (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  actor_id uuid not null,
  key text not null,
  version integer not null,
  definition jsonb not null,
  disabled_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  constraint execution_capabilities_version_check check (version > 0),
  constraint execution_capabilities_pkey primary key (id),
  constraint execution_capabilities_workspace_id_id_key unique (workspace_id, id),
  constraint execution_capabilities_workspace_id_key_version_key unique (workspace_id, key, version)
);
create table execution_events (
  id uuid default uuidv7() not null,
  run_id uuid not null,
  actor_id uuid,
  node_id uuid,
  operation_id uuid,
  revision integer not null,
  kind text not null,
  payload jsonb not null,
  isolated boolean default false not null,
  created_at timestamp with time zone default clock_timestamp() not null,
  constraint execution_events_revision_check check (revision > 0),
  constraint execution_events_pkey primary key (id)
);
create table execution_nodes (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  project_id uuid,
  actor_id uuid not null,
  name text not null,
  kind text not null,
  capabilities jsonb not null,
  token_hash text not null,
  epoch integer not null,
  expires_at timestamp with time zone not null,
  disabled_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  constraint execution_nodes_epoch_check check (epoch > 0),
  constraint execution_nodes_kind_check check (kind in ('node', 'external')),
  constraint execution_nodes_pkey primary key (id),
  constraint execution_nodes_token_hash_key unique (token_hash)
);
create table execution_outputs (
  run_id uuid not null,
  attachment_id uuid not null,
  constraint execution_outputs_pkey primary key (attachment_id)
);
create table execution_receipts (
  node_id uuid not null,
  operation_id uuid not null,
  run_id uuid not null,
  digest text not null,
  result jsonb not null,
  created_at timestamp with time zone default now() not null,
  constraint execution_receipts_pkey primary key (node_id, operation_id)
);
create table execution_runs (
  id uuid default uuidv7() not null,
  action_id uuid not null,
  node_id uuid not null,
  generation integer not null,
  auth_generation integer not null,
  state text not null,
  revision integer default 1 not null,
  sequence integer default 0 not null,
  answered boolean default false not null,
  expires_at timestamp with time zone,
  deadline timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  constraint execution_runs_auth_generation_check check (auth_generation > 0),
  constraint execution_runs_generation_check check (generation > 0),
  constraint execution_runs_revision_check check (revision > 0),
  constraint execution_runs_sequence_check check (sequence >= 0),
  constraint execution_runs_state_check check (state in ('queued', 'claimed', 'running', 'waiting', 'submitted', 'failed', 'stopping', 'stopped', 'review')),
  constraint execution_runs_pkey primary key (id),
  constraint execution_runs_action_id_generation_key unique (action_id, generation)
);
create table git_checkouts (
  id uuid default uuidv7() not null,
  item_id uuid not null,
  actor_id uuid not null,
  revision integer not null,
  repository text not null,
  ref text not null,
  baseline text not null,
  paths jsonb not null,
  digest text not null,
  created_at timestamp with time zone default clock_timestamp() not null,
  constraint git_checkouts_baseline_check check (baseline ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  constraint git_checkouts_digest_check check (digest ~ '^[0-9a-f]{64}$'),
  constraint git_checkouts_paths_check check (jsonb_typeof(paths) = 'object'),
  constraint git_checkouts_revision_check check (revision > 0),
  constraint git_checkouts_pkey primary key (id),
  constraint git_checkouts_item_id_id_baseline_key unique (item_id, id, baseline)
);
create table git_events (
  id uuid default uuidv7() not null,
  item_id uuid not null,
  actor_id uuid not null,
  revision_id uuid not null,
  commit_sha text not null,
  source text not null,
  payload jsonb not null,
  created_at timestamp with time zone default clock_timestamp() not null,
  constraint git_events_payload_check check (jsonb_typeof(payload) = 'object'),
  constraint git_events_source_check check (source in ('manual', 'github')),
  constraint git_events_pkey primary key (id)
);
create table git_revisions (
  id uuid default uuidv7() not null,
  item_id uuid not null,
  actor_id uuid not null,
  revision integer not null,
  checkout_id uuid not null,
  baseline text not null,
  commit_sha text,
  patch text not null,
  files jsonb not null,
  digest text not null,
  created_at timestamp with time zone default clock_timestamp() not null,
  constraint git_revisions_check check (commit_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' and commit_sha <> baseline),
  constraint git_revisions_digest_check check (digest ~ '^[0-9a-f]{64}$'),
  constraint git_revisions_files_check check (jsonb_array_length(files) > 0),
  constraint git_revisions_patch_check check (length(patch) > 0),
  constraint git_revisions_revision_check check (revision > 0),
  constraint git_revisions_pkey primary key (id),
  constraint git_revisions_item_id_id_commit_sha_key unique (item_id, id, commit_sha)
);
alter table execution_actions add constraint execution_actions_item_id_candidate_id_fkey foreign key (item_id, candidate_id) references candidates(item_id, id);
alter table execution_actions add constraint execution_actions_workspace_id_actor_id_fkey foreign key (workspace_id, actor_id) references members(workspace_id, user_id);
alter table execution_actions add constraint execution_actions_workspace_id_capability_id_fkey foreign key (workspace_id, capability_id) references execution_capabilities(workspace_id, id);
alter table execution_actions add constraint execution_actions_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
alter table execution_capabilities add constraint execution_capabilities_workspace_id_actor_id_fkey foreign key (workspace_id, actor_id) references members(workspace_id, user_id);
alter table execution_capabilities add constraint execution_capabilities_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table execution_events add constraint execution_events_actor_id_fkey foreign key (actor_id) references accounts(id);
alter table execution_events add constraint execution_events_node_id_fkey foreign key (node_id) references execution_nodes(id);
alter table execution_events add constraint execution_events_run_id_fkey foreign key (run_id) references execution_runs(id);
alter table execution_nodes add constraint execution_nodes_workspace_id_actor_id_fkey foreign key (workspace_id, actor_id) references members(workspace_id, user_id);
alter table execution_nodes add constraint execution_nodes_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table execution_nodes add constraint execution_nodes_workspace_id_project_id_fkey foreign key (workspace_id, project_id) references projects(workspace_id, id);
alter table execution_outputs add constraint execution_outputs_attachment_id_fkey foreign key (attachment_id) references attachments(id);
alter table execution_outputs add constraint execution_outputs_run_id_fkey foreign key (run_id) references execution_runs(id);
alter table execution_receipts add constraint execution_receipts_node_id_fkey foreign key (node_id) references execution_nodes(id);
alter table execution_receipts add constraint execution_receipts_run_id_fkey foreign key (run_id) references execution_runs(id);
alter table execution_runs add constraint execution_runs_action_id_fkey foreign key (action_id) references execution_actions(id);
alter table execution_runs add constraint execution_runs_node_id_fkey foreign key (node_id) references execution_nodes(id);
alter table git_checkouts add constraint git_checkouts_actor_id_fkey foreign key (actor_id) references accounts(id);
alter table git_checkouts add constraint git_checkouts_item_id_fkey foreign key (item_id) references items(id);
alter table git_events add constraint git_events_actor_id_fkey foreign key (actor_id) references accounts(id);
alter table git_events add constraint git_events_item_id_revision_id_commit_sha_fkey foreign key (item_id, revision_id, commit_sha) references git_revisions(item_id, id, commit_sha);
alter table git_revisions add constraint git_revisions_actor_id_fkey foreign key (actor_id) references accounts(id);
alter table git_revisions add constraint git_revisions_item_id_checkout_id_baseline_fkey foreign key (item_id, checkout_id, baseline) references git_checkouts(item_id, id, baseline);
create index execution_expiry on execution_runs(expires_at) where state in ('claimed','running','waiting');
create index execution_item on execution_actions(item_id,id);
create index execution_node_scope on execution_nodes(workspace_id,project_id);
create unique index execution_one_attempt on execution_runs(action_id) where state in ('queued','claimed','running','waiting','stopping');
create unique index execution_order on execution_events(run_id,revision) where not isolated;
create index execution_output_run on execution_outputs(run_id);
create index execution_queue on execution_runs(node_id,state);
create index git_events_item on git_events(item_id,id);
