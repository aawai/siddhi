create table execution_approvals (
  id uuid default uuidv7() not null,
  run_id uuid not null,
  actor_id uuid not null,
  bounds jsonb not null,
  description text not null,
  fingerprint text not null,
  state text default 'pending' not null,
  revision integer default 1 not null,
  decided_by uuid,
  reason text,
  created_at timestamp with time zone default clock_timestamp() not null,
  decided_at timestamp with time zone,
  consumed_at timestamp with time zone,
  consumption_id uuid,
  constraint execution_approvals_bounds_check check (jsonb_typeof(bounds) = 'object'),
  constraint execution_approvals_revision_check check (revision > 0),
  constraint execution_approvals_state_check check (state in ('pending', 'approved', 'denied', 'consumed')),
  constraint execution_approvals_pkey primary key (id),
  constraint execution_approvals_consumption_id_key unique (consumption_id)
);
create table execution_budgets (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  project_id uuid,
  revision integer default 1 not null,
  limit_micros bigint not null,
  actor_id uuid not null,
  epoch integer not null,
  updated_at timestamp with time zone default clock_timestamp() not null,
  constraint execution_budgets_epoch_check check (epoch > 0),
  constraint execution_budgets_limit_micros_check check (limit_micros between 0 and 1000000000000),
  constraint execution_budgets_revision_check check (revision > 0),
  constraint execution_budgets_pkey primary key (id),
  constraint execution_budgets_workspace_id_project_id_key unique nulls not distinct (workspace_id, project_id)
);
create table execution_orders (
  id uuid default uuidv7() not null,
  operation_id uuid not null,
  workspace_id uuid not null,
  project_id uuid,
  action_id uuid not null,
  run_id uuid not null,
  epoch integer not null,
  auth_generation integer not null,
  provider_id uuid not null,
  kind text not null,
  actor_id uuid not null,
  fingerprint text not null,
  request_digest text not null,
  state text not null,
  revision integer default 1 not null,
  reserved_micros bigint not null,
  actual_micros bigint,
  proof text,
  recovered boolean default false not null,
  created_at timestamp with time zone default clock_timestamp() not null,
  updated_at timestamp with time zone default clock_timestamp() not null,
  constraint execution_orders_actual_micros_check check (actual_micros between 0 and 1000000000000),
  constraint execution_orders_auth_generation_check check (auth_generation > 0),
  constraint execution_orders_check check (state in ('settled', 'released') = (actual_micros is not null)),
  constraint execution_orders_check1 check (state <> 'released' or actual_micros = 0),
  constraint execution_orders_epoch_check check (epoch > 0),
  constraint execution_orders_fingerprint_check check (fingerprint ~ '^[0-9a-f]{64}$'),
  constraint execution_orders_kind_check check (kind in ('model', 'tool')),
  constraint execution_orders_request_digest_check check (request_digest ~ '^[0-9a-f]{64}$'),
  constraint execution_orders_reserved_micros_check check (reserved_micros between 0 and 1000000000000),
  constraint execution_orders_revision_check check (revision > 0),
  constraint execution_orders_state_check check (state in ('reserved', 'sent', 'unknown', 'settled', 'released')),
  constraint execution_orders_pkey primary key (id),
  constraint execution_orders_operation_id_key unique (operation_id)
);
create table execution_recovery (
  epoch integer not null,
  verified boolean not null,
  outcome jsonb not null,
  reviewed_at timestamp with time zone,
  review text,
  constraint execution_recovery_epoch_check check (epoch > 1),
  constraint execution_recovery_pkey primary key (epoch)
);
create table metering_journal (
  singleton boolean default true not null,
  sequence bigint default 0 not null,
  checksum text default repeat('0', 64) not null,
  blocked text,
  constraint metering_journal_checksum_check check (checksum ~ '^[0-9a-f]{64}$'),
  constraint metering_journal_sequence_check check (sequence >= 0),
  constraint metering_journal_singleton_check check (singleton),
  constraint metering_journal_pkey primary key (singleton)
);
alter table execution_approvals add constraint execution_approvals_actor_id_fkey foreign key (actor_id) references accounts(id);
alter table execution_approvals add constraint execution_approvals_decided_by_fkey foreign key (decided_by) references accounts(id);
alter table execution_approvals add constraint execution_approvals_run_id_fkey foreign key (run_id) references execution_runs(id);
alter table execution_budgets add constraint execution_budgets_actor_id_fkey foreign key (actor_id) references accounts(id);
alter table execution_budgets add constraint execution_budgets_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table execution_budgets add constraint execution_budgets_workspace_id_project_id_fkey foreign key (workspace_id, project_id) references projects(workspace_id, id);
create index execution_approvals_run on execution_approvals(run_id,id);
create index execution_orders_action on execution_orders(action_id,run_id);
create index execution_orders_workspace on execution_orders(workspace_id,project_id);
