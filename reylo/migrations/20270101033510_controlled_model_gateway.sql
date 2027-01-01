create table execution_hosts (
  node_id uuid not null,
  executor text not null,
  generation integer not null,
  constraint execution_hosts_executor_check check (executor in ('omp', 'codex')),
  constraint execution_hosts_generation_check check (generation > 0),
  constraint execution_hosts_pkey primary key (node_id)
);
create table model_catalog (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  provider_id uuid not null,
  revision integer default 1 not null,
  name text not null,
  display_name text not null,
  enabled boolean not null,
  is_default boolean not null,
  info jsonb not null,
  input_micros_per_million bigint,
  output_micros_per_million bigint,
  constraint model_catalog_check check (not is_default or enabled),
  constraint model_catalog_input_micros_per_million_check check (input_micros_per_million >= 0),
  constraint model_catalog_output_micros_per_million_check check (output_micros_per_million >= 0),
  constraint model_catalog_revision_check check (revision > 0),
  constraint model_catalog_pkey primary key (id),
  constraint model_catalog_provider_id_name_key unique (provider_id, name)
);
create table model_controls (
  workspace_id uuid not null,
  generation integer default 1 not null,
  enabled boolean default false not null,
  constraint model_controls_generation_check check (generation > 0),
  constraint model_controls_pkey primary key (workspace_id)
);
create table model_exits (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  purpose text,
  provider_id uuid,
  generation integer not null,
  event text not null,
  operation_id uuid not null,
  code text,
  at timestamp with time zone default clock_timestamp() not null,
  constraint model_exits_event_check check (event in ('enabled', 'disabled', 'dispatched', 'refused')),
  constraint model_exits_purpose_check check (purpose in ('catalog', 'probe', 'generation')),
  constraint model_exits_pkey primary key (id)
);
create table model_origins (
  workspace_id uuid not null,
  origin text not null,
  kind text not null,
  purpose text not null,
  allow boolean not null,
  plaintext boolean not null,
  constraint model_origins_kind_check check (kind in ('public', 'private', 'loopback')),
  constraint model_origins_purpose_check check (purpose in ('catalog', 'probe', 'generation')),
  constraint model_origins_pkey primary key (workspace_id, origin, kind, purpose)
);
create table model_providers (
  id uuid default uuidv7() not null,
  workspace_id uuid not null,
  revision integer default 1 not null,
  name text not null,
  protocol text not null,
  base_url text not null,
  enabled boolean not null,
  anonymous boolean default false not null,
  secret jsonb,
  last_refresh timestamp with time zone,
  last_error text,
  constraint model_providers_check check (not anonymous or secret is null),
  constraint model_providers_protocol_check check (protocol in ('openai', 'anthropic')),
  constraint model_providers_revision_check check (revision > 0),
  constraint model_providers_pkey primary key (id),
  constraint model_providers_workspace_id_id_key unique (workspace_id, id)
);
alter table execution_hosts add constraint execution_hosts_node_id_fkey foreign key (node_id) references execution_nodes(id);
alter table model_catalog add constraint model_catalog_workspace_id_provider_id_fkey foreign key (workspace_id, provider_id) references model_providers(workspace_id, id);
alter table model_controls add constraint model_controls_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table model_exits add constraint model_exits_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table model_origins add constraint model_origins_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
alter table model_providers add constraint model_providers_workspace_id_fkey foreign key (workspace_id) references workspaces(id);
create index model_catalog_workspace on model_catalog(workspace_id,provider_id);
create unique index model_dispatch_once on model_exits(workspace_id,operation_id) where event='dispatched';
create index model_exits_recent on model_exits(workspace_id,id);
create unique index model_one_default on model_catalog(workspace_id) where is_default;
