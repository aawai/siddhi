create table document_suggestions (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    document_id uuid not null,
    revision integer not null,
    block_id uuid not null,
    start_offset integer not null check (start_offset >= 0),
    end_offset integer not null check (end_offset > start_offset),
    quote text not null,
    replacement text not null check (replacement <> quote),
    author_id uuid not null,
    created_at timestamptz not null default now(),
    decision text check (decision in ('accept','reject')),
    decided_by uuid,
    decided_at timestamptz,
    decided_revision integer,
    applied_offset integer check (applied_offset >= 0),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (document_id,revision,block_id) references document_blocks,
    foreign key (workspace_id,author_id) references members,
    foreign key (workspace_id,decided_by) references members,
    foreign key (document_id,decided_revision) references document_revisions,
    check ((decision is null) = (decided_by is null) and (decision is null) = (decided_at is null)
        and (decision is null) = (decided_revision is null) and (decision is not distinct from 'accept') = (applied_offset is not null)),
    check (decided_revision >= revision and (decision <> 'accept' or decided_revision > revision))
);
create index suggestions_by_document on document_suggestions(document_id,(decision is null) desc,id desc);
create unique index applied_document_suggestion on document_suggestions(document_id,decided_revision) where decision='accept';

create table condition_exclusions (
    workspace_id uuid not null,
    item_id uuid not null,
    agreement_id uuid not null,
    condition_id uuid not null,
    target_id uuid not null,
    edge_created_at timestamptz not null,
    primary key (agreement_id,condition_id,target_id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,target_id) references items(workspace_id,id),
    foreign key (item_id,agreement_id) references agreements(item_id,id),
    foreign key (agreement_id,condition_id) references conditions
);

create table knowledge_links (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    item_revision integer not null check (item_revision > 0),
    document_id uuid not null,
    revision integer not null,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    unique (item_id,document_id,revision),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (document_id,revision) references document_revisions,
    foreign key (workspace_id,author_id) references members
);
create index knowledge_by_document on knowledge_links(document_id,revision);
create table knowledge_templates (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    document_id uuid not null,
    maintainer_id uuid not null,
    unique (id,document_id),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (workspace_id,maintainer_id) references members
);
create index knowledge_templates_by_document on knowledge_templates(document_id);
create table knowledge_versions (
    template_id uuid not null,
    version integer not null check (version > 0),
    document_id uuid not null,
    revision integer not null,
    rules jsonb not null check (jsonb_typeof(rules)='object'),
    created_at timestamptz not null default now(),
    primary key (template_id,version),
    foreign key (template_id,document_id) references knowledge_templates(id,document_id),
    foreign key (document_id,revision) references document_revisions
);
create table knowledge_instances (
    agreement_id uuid primary key references agreements,
    operation_id uuid not null,
    template_id uuid not null,
    version integer not null,
    foreign key (template_id,version) references knowledge_versions
);

create table signal_channels (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    user_id uuid not null,
    generation integer not null check (generation > 0),
    project_id uuid,
    private_grant uuid check (private_grant is null or private_grant=project_id),
    topic text not null check (topic in ('related','decision','handoff','delivery')),
    revision integer not null default 1 check (revision > 0),
    subscribed_at timestamptz,
    token_hash text unique,
    issued_at timestamptz,
    expires_at timestamptz,
    refreshed_id uuid not null default uuidv7(),
    unique nulls not distinct (workspace_id,user_id,generation,project_id,topic),
    foreign key (workspace_id,user_id) references members,
    foreign key (workspace_id,project_id) references projects(workspace_id,id),
    foreign key (private_grant,user_id) references project_members(project_id,user_id) on delete cascade,
    check ((token_hash is null and issued_at is null and expires_at is null) or
           (token_hash is not null and issued_at is not null and expires_at is not null and expires_at>issued_at)),
    check (case when topic='related' then subscribed_at is null else subscribed_at is not null or token_hash is null end)
);

create table git_branch_approvals (
    id uuid primary key default uuidv7(),
    item_id uuid not null,
    actor_id uuid not null references accounts,
    revision integer not null check (revision > 0),
    checkout_id uuid not null,
    baseline text not null,
    repository text not null,
    branch text not null,
    generation integer not null check (generation > 0),
    authority text not null check (authority ~ '^[0-9a-f]{64}$'),
    expires_at timestamptz not null default clock_timestamp() + interval '5 minutes',
    consumption_id uuid,
    status text not null default 'pending' check (status in ('pending','blocked','unknown','created')),
    check ((status='pending')=(consumption_id is null)),
    foreign key (item_id,checkout_id,baseline) references git_checkouts(item_id,id,baseline)
);
create index git_branch_history on git_branch_approvals(item_id,checkout_id,id);
create unique index git_branch_dispatch on git_branch_approvals(repository,branch) where status in ('unknown','created');

create table execution_methods (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    document_id uuid not null,
    source_revision integer not null,
    version integer not null check (version > 0),
    capability_id uuid not null,
    maintainer_id uuid not null,
    contributor_ids uuid[] not null,
    scope text not null,
    instructions text not null,
    epoch integer not null check (epoch > 0),
    created_at timestamptz not null default now(),
    approved_by uuid,
    approved_at timestamptz,
    check ((approved_by is null) = (approved_at is null)),
    unique (document_id,version),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (document_id,source_revision) references document_revisions(document_id,revision),
    foreign key (workspace_id,capability_id) references execution_capabilities(workspace_id,id),
    foreign key (workspace_id,maintainer_id) references members,
    foreign key (workspace_id,approved_by) references members
);
create index execution_method_space on execution_methods(workspace_id,document_id);
create table execution_feedback (
    run_id uuid primary key references execution_runs,
    method_id uuid not null references execution_methods,
    actor_id uuid not null references accounts,
    verdict text not null check (verdict in ('useful','rework')),
    evidence text not null,
    created_at timestamptz not null default now()
);
create index execution_method_feedback on execution_feedback(method_id);
create table execution_presence (
    node_id uuid primary key references execution_nodes,
    capabilities jsonb not null,
    seen_at timestamptz not null default clock_timestamp()
);

-- Preserve dispatch identities across restores without importing missing
-- projects, member grants, credentials, checkout contents or item titles.
create table recovered_git_branches (
    approval_id uuid primary key,
    actor_id uuid not null,
    item_id uuid not null,
    checkout_id uuid not null,
    checkout_digest text not null check (checkout_digest ~ '^[0-9a-f]{64}$'),
    repository_digest text not null check (repository_digest ~ '^[0-9a-f]{64}$'),
    branch text not null,
    revision integer not null check (revision > 0),
    status text not null check (status in ('unknown','created','blocked')),
    baseline text not null check (baseline ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    source_ref text not null,
    workspace_id uuid not null,
    project_id uuid,
    private boolean not null
);
create index recovered_branch_history on recovered_git_branches(item_id,checkout_id,approval_id);
create unique index recovered_branch_dispatch on recovered_git_branches(repository_digest,branch) where status in ('unknown','created');

create table execution_method_revocations (
    action_id uuid primary key references execution_actions,
    revoked_at timestamptz not null default clock_timestamp()
);
