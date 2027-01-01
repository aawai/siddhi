create table installation (
    singleton boolean primary key default true check (singleton),
    id uuid not null unique default uuidv7(),
    format_version integer not null default 1 check (format_version > 0),
    pg_major integer not null default 19,
    generation integer not null default 1 check (generation > 0),
    safe_mode boolean not null default false
);

create table accounts (
    id uuid primary key default uuidv7(),
    handle text not null unique,
    password_hash text not null,
    local_owner boolean not null default false,
    disabled_at timestamptz,
    created_at timestamptz not null default now()
);
create unique index one_local_owner on accounts (local_owner) where local_owner;
create table sessions (
    id uuid primary key default uuidv7(),
    token_hash text not null unique,
    user_id uuid not null references accounts,
    generation integer not null check (generation > 0),
    expires_at timestamptz not null
);
create index user_sessions on sessions(user_id);
create table workspaces (
    id uuid primary key default uuidv7(),
    name text not null,
    personal_owner uuid unique references accounts,
    created_at timestamptz not null default now()
);
create table members (
    workspace_id uuid not null references workspaces,
    user_id uuid not null references accounts,
    role text not null check (role in ('owner','member')),
    active boolean not null default true,
    primary key (workspace_id,user_id)
);
create table projects (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    name text not null,
    private boolean not null,
    owner_id uuid not null,
    archived_at timestamptz,
    unique (workspace_id,id),
    foreign key (workspace_id,owner_id) references members
);
create table project_members (
    workspace_id uuid not null,
    project_id uuid not null,
    user_id uuid not null,
    primary key (project_id,user_id),
    foreign key (workspace_id,project_id) references projects(workspace_id,id),
    foreign key (workspace_id,user_id) references members
);
create table invitations (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    project_id uuid,
    token_hash text not null unique,
    generation integer not null check (generation > 0),
    issuer_id uuid not null,
    expires_at timestamptz not null,
    used_by uuid references accounts,
    revoked_at timestamptz,
    foreign key (workspace_id,project_id) references projects(workspace_id,id),
    foreign key (workspace_id,issuer_id) references members
);

create table documents (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    project_id uuid,
    author_id uuid not null,
    private boolean not null default false,
    revision integer not null default 1 check (revision >= 1),
    updated_at timestamptz not null default now(),
    unique (workspace_id,id),
    foreign key (workspace_id,project_id) references projects(workspace_id,id),
    foreign key (workspace_id,author_id) references members
);
create table document_revisions (
    workspace_id uuid not null,
    document_id uuid not null,
    revision integer not null check (revision >= 1),
    title text not null,
    body jsonb not null check (jsonb_typeof(body) = 'object' and (body->>'type' = 'doc') is true),
    digest text not null,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    primary key (document_id,revision),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (workspace_id,author_id) references members
);
alter table documents add constraint document_head foreign key (id,revision) references document_revisions(document_id,revision) deferrable initially deferred;
create table document_blocks (
    document_id uuid not null,
    revision integer not null,
    block_id uuid not null,
    ordinal integer not null check(ordinal >= 0),
    plain_text text not null,
    primary key (document_id, revision, block_id),
    unique (document_id, revision, ordinal),
    foreign key (document_id,revision) references document_revisions
);
create table anchors (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    document_id uuid not null,
    revision integer not null,
    block_id uuid not null,
    start_offset integer not null check (start_offset >= 0),
    end_offset integer not null check (end_offset > start_offset),
    quote text not null,
    context_hash text not null,
    unique (workspace_id,id),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (document_id,revision,block_id) references document_blocks
);

create table items (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    project_id uuid,
    owner_id uuid not null,
    assignee_id uuid,
    title text not null,
    description text not null default '',
    private boolean not null default false,
    kind text not null check (kind in ('quick','standard')),
    status text not null default 'pending' check (status in ('pending','working','review','done','cancelled')),
    revision integer not null default 1 check (revision >= 1),
    anchor_id uuid,
    agreement_id uuid,
    candidate_id uuid,
    accepted_id uuid,
    delivered_id uuid,
    published_id uuid,
    round_id uuid,
    updated_at timestamptz not null default now(),
    unique (workspace_id,id),
    foreign key (workspace_id,project_id) references projects(workspace_id,id),
    foreign key (workspace_id,owner_id) references members,
    foreign key (workspace_id,assignee_id) references members,
    foreign key (workspace_id,anchor_id) references anchors(workspace_id,id),
    check (status <> 'review' or (agreement_id is not null and candidate_id is not null and round_id is not null)),
    check (status <> 'done' or (accepted_id is not null and delivered_id is not null and round_id is not null))
);
create index workspace_items on items(workspace_id,updated_at desc,id);
create index workspace_documents on documents(workspace_id,updated_at desc,id);
create table item_source_history (
    workspace_id uuid not null,
    item_id uuid not null,
    item_revision integer not null check (item_revision >= 1),
    anchor_id uuid not null,
    primary key (item_id,item_revision),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,anchor_id) references anchors(workspace_id,id)
);
create table questions (
    id uuid primary key default uuidv7(),
    item_revision integer not null default 0 check (item_revision >= 0),
    anchor_id uuid,
    workspace_id uuid not null,
    item_id uuid not null,
    author_id uuid not null,
    respondent_id uuid not null,
    body text not null,
    blocking boolean not null,
    created_at timestamptz not null default now(),
    unique (workspace_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,author_id) references members,
    unique (item_id,id),
    foreign key (workspace_id,respondent_id) references members,
    foreign key (workspace_id,anchor_id) references anchors(workspace_id,id)
);
create index item_questions on questions(item_id);
create table answers (
    id uuid primary key default uuidv7(),
    item_revision integer not null default 0 check (item_revision >= 0),
    anchor_id uuid,
    workspace_id uuid not null,
    question_id uuid not null,
    body text not null,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    foreign key (workspace_id,question_id) references questions(workspace_id,id),
    foreign key (workspace_id,author_id) references members,
    foreign key (workspace_id,anchor_id) references anchors(workspace_id,id)
);
create index question_answers on answers(question_id);
create table decisions (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    question_id uuid not null,
    predecessor_id uuid,
    anchor_id uuid,
    body text not null,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    unique (question_id,id),
    unique nulls not distinct (question_id,predecessor_id),
    foreign key (workspace_id,question_id) references questions(workspace_id,id),
    foreign key (question_id,predecessor_id) references decisions(question_id,id),
    foreign key (workspace_id,anchor_id) references anchors(workspace_id,id),
    foreign key (workspace_id,author_id) references members
);

create table agreements (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    version integer not null check (version >= 1),
    status text not null check (status in ('draft','pending','active','superseded')),
    snapshot jsonb not null check (jsonb_typeof(snapshot)='object'),
    acceptor_id uuid not null,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    unique (item_id,version),
    unique (item_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,acceptor_id) references members,
    foreign key (workspace_id,author_id) references members
);
create unique index active_agreement on agreements(item_id) where status='active';
create unique index proposed_agreement on agreements(item_id) where status in ('draft','pending');
create table conditions (
    agreement_id uuid not null references agreements,
    id uuid not null default uuidv7(),
    revision integer not null default 1 check (revision >= 1),
    ordinal integer not null check(ordinal >= 0),
    body text not null,
    required boolean not null default true,
    primary key (agreement_id,id),
    unique (agreement_id,id,revision),
    unique (agreement_id,ordinal)
);
create table candidates (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    agreement_id uuid not null,
    version integer not null check (version >= 1),
    parent_id uuid,
    author_id uuid not null,
    implementations jsonb not null default '[]' check (jsonb_typeof(implementations)='array'),
    body text not null,
    digest text not null,
    status text not null check (status in ('submitted','review','returned','accepted','abandoned')),
    created_at timestamptz not null default now(),
    unique (item_id,version),
    unique (item_id,id),
    unique (agreement_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,author_id) references members,
    foreign key (item_id,parent_id) references candidates(item_id,id),
    foreign key (item_id,agreement_id) references agreements(item_id,id)
);
create table evidence (
    id uuid primary key default uuidv7(),
    dependency_snapshot jsonb not null default '[]' check (jsonb_typeof(dependency_snapshot)='array'),
    item_revision integer not null default 0 check (item_revision >= 0),
    workspace_id uuid not null,
    item_id uuid not null,
    agreement_id uuid not null,
    candidate_id uuid not null,
    condition_id uuid not null,
    condition_revision integer not null,
    author_id uuid not null,
    verdict text not null check (verdict in ('pass','fail','review')),
    body text not null,
    created_at timestamptz not null default now(),
    unique (candidate_id,condition_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,author_id) references members,
    foreign key (item_id,candidate_id) references candidates(item_id,id),
    foreign key (agreement_id,candidate_id) references candidates(agreement_id,id),
    foreign key (agreement_id,condition_id,condition_revision) references conditions(agreement_id,id,revision)
);
create index item_evidence on evidence(item_id,item_revision,id);
create table review_rounds (
    id uuid primary key default uuidv7(),
    dependency_snapshot jsonb not null default '[]' check (jsonb_typeof(dependency_snapshot) = 'array'),
    item_revision integer not null default 0 check (item_revision >= 0),
    item_id uuid not null,
    agreement_id uuid not null,
    candidate_id uuid not null,
    status text not null check (status in ('pending','signed','returned','invalidated')),
    created_at timestamptz not null default now(),
    unique (item_id,id),
    unique (id,candidate_id),
    foreign key (item_id,agreement_id) references agreements(item_id,id),
    foreign key (agreement_id,candidate_id) references candidates(agreement_id,id)
);
create unique index pending_round on review_rounds(item_id) where status='pending';
create table round_evidence (
    round_id uuid not null,
    candidate_id uuid not null,
    condition_id uuid not null,
    evidence_id uuid not null,
    primary key (round_id,condition_id),
    foreign key (round_id,candidate_id) references review_rounds(id,candidate_id),
    foreign key (candidate_id,condition_id,evidence_id) references evidence(candidate_id,condition_id,id)
);
create table signatures (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    round_id uuid not null,
    signer_id uuid not null,
    verdict text not null check (verdict in ('accepted','returned')),
    reason text not null default '',
    created_at timestamptz not null default now(),
    check (verdict <> 'returned' or length(trim(reason)) > 0),
    unique (round_id,signer_id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,signer_id) references members,
    foreign key (item_id,round_id) references review_rounds(item_id,id)
);
alter table items add constraint active_agreement_ref foreign key (id,agreement_id) references agreements(item_id,id);
alter table items add constraint current_candidate_ref foreign key (id,candidate_id) references candidates(item_id,id);
alter table items add constraint accepted_candidate_ref foreign key (id,accepted_id) references candidates(item_id,id);
alter table items add constraint delivered_candidate_ref foreign key (id,delivered_id) references candidates(item_id,id);
alter table items add constraint published_candidate_ref foreign key (id,published_id) references candidates(item_id,id);
alter table items add constraint review_round_ref foreign key (id,round_id) references review_rounds(item_id,id);

create table receipts (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    actor_id uuid not null,
    command text not null,
    operation_id uuid not null,
    digest text not null,
    resource_id uuid not null,
    result jsonb not null,
    created_at timestamptz not null default now(),
    unique (workspace_id,actor_id,command,operation_id),
    foreign key (workspace_id,actor_id) references members
);
create table document_write_fences (
    workspace_id uuid not null,
    actor_id uuid not null,
    command text not null check (command in ('document.create','document.save')),
    operation_id uuid not null,
    generation integer not null check (generation > 0),
    target_id uuid,
    digest text,
    retry_token uuid,
    primary key (workspace_id,actor_id,command,operation_id),
    foreign key (workspace_id,actor_id) references members,
    check (command <> 'document.save' or target_id is not null),
    check ((digest is null) = (retry_token is null))
);
create table audit (
    id uuid primary key default uuidv7(),
    workspace_id uuid references workspaces,
    actor_id uuid references accounts,
    command text not null,
    operation_id uuid,
    resource_id uuid,
    details jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
);
create index resource_history on audit(workspace_id,resource_id,id);
create table outbox (
    id uuid primary key default uuidv7(),
    audit_id uuid not null unique references audit,
    generation integer not null check (generation > 0),
    dispatched_at timestamptz,
    created_at timestamptz not null default now()
);
create table backups (
    id uuid primary key default uuidv7(),
    installation_id uuid not null references installation(id),
    generation integer not null check (generation > 0),
    trigger_kind text not null check (trigger_kind in ('manual','migration','scheduled')),
    state text not null check (state in ('creating','verified','failed')),
    checksum text,
    created_at timestamptz not null default now(),
    finished_at timestamptz,
    error_code text,
    check (state <> 'verified' or (checksum is not null and finished_at is not null))
);
create table recoveries (
    id uuid primary key default uuidv7(),
    installation_id uuid not null references installation(id),
    generation integer not null unique check (generation > 1),
    backup_id uuid not null,
    backup_at timestamptz not null,
    switch_at timestamptz,
    token_hash text,
    token_expires timestamptz,
    completed_at timestamptz,
    reviewed_users uuid[] not null default '{}'
);

alter table workspaces add column storage_quota bigint not null default 5368709120 check (storage_quota >= 0);
create table storage_objects (
    digest text primary key check (digest ~ '^[0-9a-f]{64}$'),
    bytes bigint not null check (bytes > 0),
    created_at timestamptz not null default now(),
    unique (digest,bytes)
);
create table attachments (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    document_id uuid,
    item_id uuid,
    owner_id uuid not null,
    name text not null,
    mime text not null,
    bytes bigint not null check (bytes > 0),
    received bigint not null default 0 check (received between 0 and bytes),
    generation integer not null check (generation > 0),
    expected_digest text check (expected_digest ~ '^[0-9a-f]{64}$'),
    digest text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    completed_at timestamptz,
    cancelled_at timestamptz,
    check ((document_id is null) <> (item_id is null)),
    check ((digest is null) = (completed_at is null)),
    check (digest is null or (received = bytes and cancelled_at is null and (expected_digest is null or expected_digest=digest))),
    unique (document_id,id),
    unique (item_id,id),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,owner_id) references members,
    foreign key (digest,bytes) references storage_objects(digest,bytes)
);
create index attachment_quota on attachments(workspace_id) where cancelled_at is null;
create index attached_object on attachments(digest) where digest is not null;
create table document_attachments (
    document_id uuid not null,
    revision integer not null,
    attachment_id uuid not null,
    primary key (document_id,revision,attachment_id),
    foreign key (document_id,revision) references document_revisions,
    foreign key (document_id,attachment_id) references attachments(document_id,id)
);
create table candidate_materials (
    item_id uuid not null,
    candidate_id uuid not null,
    attachment_id uuid not null,
    primary key (candidate_id,attachment_id),
    foreign key (item_id,candidate_id) references candidates(item_id,id),
    foreign key (item_id,attachment_id) references attachments(item_id,id)
);
create table candidate_sources (
    workspace_id uuid not null,
    item_id uuid not null,
    candidate_id uuid not null,
    ordinal integer not null check (ordinal>=0),
    document_id uuid,
    revision integer,
    url text,
    version text,
    primary key (candidate_id,ordinal),
    check ((document_id is null) <> (url is null)),
    check ((document_id is null) = (revision is null)),
    check ((url is null) = (version is null)),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (document_id,revision) references document_revisions,
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (item_id,candidate_id) references candidates(item_id,id)
);
create table import_sources (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    document_id uuid not null,
    revision integer not null,
    source text not null check (source in ('searcher','spec-clarify')),
    external_id text not null,
    source_revision text not null,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    unique (workspace_id,id),
    unique (document_id,revision),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (document_id,revision) references document_revisions,
    foreign key (workspace_id,author_id) references members
);
create table import_entries (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    source_id uuid not null,
    item_id uuid,
    external_id text not null,
    snapshot text not null,
    digest text not null check (digest ~ '^[0-9a-f]{64}$'),
    state text not null check (state in ('open','clarified','stale','withdrawn','applied','unverified')),
    evidence jsonb not null default '[]' check (jsonb_typeof(evidence)='array'),
    unique (source_id,external_id),
    foreign key (workspace_id,source_id) references import_sources(workspace_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id)
);
create table milestones (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    project_id uuid,
    name text not null,
    due_at date,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    unique (workspace_id,id),
    foreign key (workspace_id,project_id) references projects(workspace_id,id),
    foreign key (workspace_id,author_id) references members
);
alter table items add column priority smallint not null default 0 check (priority between 0 and 3);
alter table items add column tags text[] not null default '{}';
alter table items add column due_at date;
alter table items add column planned_release text not null default '';
alter table items add column milestone_id uuid;
alter table items add column archived_at timestamptz;
alter table items add constraint milestone_workspace foreign key (workspace_id,milestone_id) references milestones(workspace_id,id);
create index active_queue on items(workspace_id,updated_at desc,id desc) where archived_at is null;
create index assignment_queue on items(workspace_id,assignee_id,status,updated_at desc,id desc) where archived_at is null;
create index project_queue on items(workspace_id,project_id,updated_at desc,id desc) where archived_at is null;
create index due_queue on items(workspace_id,due_at,id) where archived_at is null;
create index item_labels on items using gin(tags);
create table item_follows (
    workspace_id uuid not null,
    item_id uuid not null,
    user_id uuid not null,
    created_at timestamptz not null default now(),
    primary key(user_id,item_id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,user_id) references members
);
create table recent_visits (
    workspace_id uuid not null,
    user_id uuid not null,
    item_id uuid,
    document_id uuid,
    visited_at timestamptz not null default now(),
    check ((item_id is null) <> (document_id is null)),
    unique nulls not distinct(user_id,item_id,document_id),
    foreign key (workspace_id,user_id) references members,
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,document_id) references documents(workspace_id,id)
);
create table item_edges (
    workspace_id uuid not null,
    item_id uuid not null,
    target_id uuid not null,
    relation text not null check (relation in ('child','requires')),
    required boolean not null,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    check (item_id <> target_id),
    primary key (item_id,target_id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,target_id) references items(workspace_id,id),
    foreign key (workspace_id,author_id) references members
);
create index incoming_edges on item_edges(target_id,item_id);
create table alternatives (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    author_id uuid not null,
    title text not null,
    body text not null,
    created_at timestamptz not null default now(),
    unique(item_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,author_id) references members
);
create table choices (
    workspace_id uuid not null,
    item_id uuid not null,
    item_revision integer not null check (item_revision > 0),
    alternative_id uuid not null,
    decider_id uuid not null,
    reason text not null,
    created_at timestamptz not null default now(),
    primary key(item_id,item_revision),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (item_id,alternative_id) references alternatives(item_id,id),
    foreign key (workspace_id,decider_id) references members
);
create table item_comments (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    parent_id uuid,
    question_id uuid,
    anchor_id uuid,
    candidate_id uuid,
    location text not null default '',
    mentions uuid[] not null default '{}',
    author_id uuid not null,
    body text not null,
    created_at timestamptz not null default now(),
    unique(item_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (item_id,parent_id) references item_comments(item_id,id),
    foreign key (item_id,question_id) references questions(item_id,id),
    foreign key (workspace_id,anchor_id) references anchors(workspace_id,id),
    foreign key (item_id,candidate_id) references candidates(item_id,id),
    foreign key (workspace_id,author_id) references members
);
create table question_reviews (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    question_id uuid not null,
    item_revision integer not null check (item_revision > 0),
    decision_id uuid,
    author_id uuid not null,
    action text not null check (action in ('reopen','maintain','conflict','resolved')),
    reason text not null,
    created_at timestamptz not null default now(),
    unique(question_id,item_revision),
    foreign key (workspace_id,question_id) references questions(workspace_id,id),
    foreign key (question_id,decision_id) references decisions(question_id,id),
    foreign key (workspace_id,author_id) references members
);
create table clauses (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    document_id uuid not null,
    revision integer not null,
    block_id uuid not null,
    decider_id uuid not null,
    author_id uuid not null,
    created_at timestamptz not null default now(),
    unique(workspace_id,id),
    unique(id,document_id,revision,decider_id),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (document_id,revision,block_id) references document_blocks,
    foreign key (workspace_id,decider_id) references members,
    foreign key (workspace_id,author_id) references members
);
create index document_clauses on clauses(document_id,block_id);
create table condition_clauses (
    workspace_id uuid not null,
    item_id uuid not null,
    agreement_id uuid not null,
    condition_id uuid not null,
    clause_id uuid not null,
    primary key (agreement_id,condition_id,clause_id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (item_id,agreement_id) references agreements(item_id,id),
    foreign key (agreement_id,condition_id) references conditions,
    foreign key (workspace_id,clause_id) references clauses(workspace_id,id)
);
create index clause_impact on condition_clauses(clause_id,item_id);
create table clause_assessments (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    agreement_id uuid not null,
    condition_id uuid not null,
    clause_id uuid not null,
    document_id uuid not null,
    old_revision integer not null,
    new_revision integer not null check (new_revision > old_revision),
    applicant_id uuid not null,
    decider_id uuid not null,
    difference jsonb not null,
    reason text not null,
    approved boolean,
    decision_reason text,
    decided_at timestamptz,
    created_at timestamptz not null default now(),
    check ((approved is null)=(decided_at is null) and (approved is null)=(decision_reason is null)),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (item_id,agreement_id) references agreements(item_id,id),
    foreign key (agreement_id,condition_id,clause_id) references condition_clauses,
    foreign key (clause_id,document_id,old_revision,decider_id) references clauses(id,document_id,revision,decider_id),
    foreign key (document_id,new_revision) references document_revisions,
    foreign key (workspace_id,applicant_id) references members,
    foreign key (workspace_id,decider_id) references members
);
create unique index outstanding_assessment on clause_assessments(agreement_id,condition_id,clause_id,new_revision) where approved is distinct from false;
create table handoffs (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    item_revision integer not null check (item_revision > 0),
    from_id uuid not null,
    to_id uuid not null,
    issuer_id uuid not null,
    agreement_id uuid,
    candidate_id uuid,
    accepted_id uuid,
    progress text not null,
    blockers text not null,
    next_step text not null,
    created_at timestamptz not null default now(),
    check (from_id <> to_id),
    unique (item_id,item_revision),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,from_id) references members,
    foreign key (workspace_id,to_id) references members,
    foreign key (workspace_id,issuer_id) references members,
    foreign key (item_id,agreement_id) references agreements(item_id,id),
    foreign key (item_id,candidate_id) references candidates(item_id,id),
    foreign key (item_id,accepted_id) references candidates(item_id,id)
);
create index handoffs_to on handoffs(to_id,workspace_id,created_at desc);
alter table questions add constraint item_question_owner unique(item_id,id);
create table search_entries (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    document_id uuid,
    item_id uuid,
    question_id uuid,
    decision_id uuid,
    revision integer not null check (revision > 0),
    block_id uuid,
    part integer not null check (part >= 0),
    plain_text text not null,
    terms tsvector not null,
    check ((document_id is null) <> (item_id is null)),
    check (decision_id is null or item_id is not null),
    check ((question_id is null) = (decision_id is null)),
    foreign key (item_id,question_id) references questions(item_id,id),
    foreign key (question_id,decision_id) references decisions(question_id,id),
    foreign key (document_id,revision) references document_revisions,
    check (block_id is null or document_id is not null),
    foreign key (workspace_id,document_id) references documents(workspace_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (document_id,revision,block_id) references document_blocks
);
create index search_tokens on search_entries using gin(terms);
create index document_search on search_entries(document_id,revision);
create index item_search on search_entries(item_id);
create table inbox_events (
    seq bigint generated always as identity primary key,
    outbox_id uuid not null unique references outbox,
    created_at timestamptz not null default now()
);
create index pending_events on outbox(generation,id) where dispatched_at is null;
create table inbox_reads (
    user_id uuid not null references accounts,
    seq bigint not null references inbox_events,
    read_at timestamptz not null default now(),
    primary key (user_id,seq)
);
create table backup_schedule (
    singleton boolean primary key default true check (singleton),
    interval_minutes integer not null check (interval_minutes between 1 and 10080),
    next_at timestamptz not null,
    last_error text,
    last_at timestamptz
);
create table git_checkouts (
    id uuid primary key default uuidv7(),
    item_id uuid not null references items,
    actor_id uuid not null references accounts,
    revision integer not null check (revision > 0),
    repository text not null,
    ref text not null,
    baseline text not null check (baseline ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    paths jsonb not null check (jsonb_typeof(paths) = 'object'),
    digest text not null check (digest ~ '^[0-9a-f]{64}$'),
    created_at timestamptz not null default clock_timestamp(),
    unique (item_id,id,baseline)
);
create table git_revisions (
    id uuid primary key default uuidv7(),
    item_id uuid not null,
    actor_id uuid not null references accounts,
    revision integer not null check (revision > 0),
    checkout_id uuid not null,
    baseline text not null,
    commit_sha text check (commit_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' and commit_sha <> baseline),
    patch text not null check (length(patch) > 0),
    files jsonb not null check (jsonb_array_length(files) > 0),
    digest text not null check (digest ~ '^[0-9a-f]{64}$'),
    created_at timestamptz not null default clock_timestamp(),
    foreign key (item_id,checkout_id,baseline) references git_checkouts(item_id,id,baseline),
    unique (item_id,id,commit_sha)
);
create table git_events (
    id uuid primary key default uuidv7(),
    item_id uuid not null,
    actor_id uuid not null references accounts,
    revision_id uuid not null,
    commit_sha text not null,
    source text not null check (source in ('manual','github','hosted')),
    payload jsonb not null check (jsonb_typeof(payload) = 'object'),
    created_at timestamptz not null default clock_timestamp(),
    foreign key (item_id,revision_id,commit_sha) references git_revisions(item_id,id,commit_sha)
);
create index git_events_item on git_events(item_id,id);
create unique index git_events_publication on git_events ((payload->>'runId'),(payload->>'action')) where source='hosted';
create table execution_capabilities (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    actor_id uuid not null,
    key text not null,
    version integer not null check (version > 0),
    definition jsonb not null,
    disabled_at timestamptz,
    created_at timestamptz not null default now(),
    unique (workspace_id,key,version),
    unique (workspace_id,id),
    foreign key (workspace_id,actor_id) references members
);
create table execution_nodes (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    project_id uuid,
    actor_id uuid not null,
    name text not null,
    kind text not null check (kind in ('node','external')),
    capabilities jsonb not null,
    token_hash text not null unique,
    epoch integer not null check (epoch > 0),
    expires_at timestamptz not null,
    disabled_at timestamptz,
    created_at timestamptz not null default now(),
    foreign key (workspace_id,actor_id) references members,
    foreign key (workspace_id,project_id) references projects(workspace_id,id)
);
create index execution_node_scope on execution_nodes(workspace_id,project_id);
create table execution_actions (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    actor_id uuid not null,
    candidate_id uuid,
    capability_id uuid not null,
    epoch integer not null check (epoch > 0),
    plan jsonb not null,
    state text not null check (state in ('waiting','ready','active','submitted','failed','stopping','stopped','review')),
    revision integer not null default 1 check (revision > 0),
    created_at timestamptz not null default now(),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,actor_id) references members,
    foreign key (workspace_id,capability_id) references execution_capabilities(workspace_id,id),
    foreign key (item_id,candidate_id) references candidates(item_id,id)
);
create index execution_item on execution_actions(item_id,id);
create table execution_runs (
    id uuid primary key default uuidv7(),
    action_id uuid not null references execution_actions,
    node_id uuid not null references execution_nodes,
    generation integer not null check (generation > 0),
    auth_generation integer not null check (auth_generation > 0),
    state text not null check (state in ('queued','claimed','running','waiting','submitted','failed','stopping','stopped','review')),
    revision integer not null default 1 check (revision > 0),
    sequence integer not null default 0 check (sequence >= 0),
    answered boolean not null default false,
    expires_at timestamptz,
    deadline timestamptz,
    created_at timestamptz not null default now(),
    unique (action_id,generation)
);
create unique index execution_one_attempt on execution_runs(action_id) where state in ('queued','claimed','running','waiting','stopping');
create index execution_queue on execution_runs(node_id,state);
create index execution_expiry on execution_runs(expires_at) where state in ('claimed','running','waiting');
create table execution_events (
    id uuid primary key default uuidv7(),
    run_id uuid not null references execution_runs,
    actor_id uuid references accounts,
    node_id uuid references execution_nodes,
    operation_id uuid,
    revision integer not null check (revision > 0),
    kind text not null,
    payload jsonb not null,
    isolated boolean not null default false,
    created_at timestamptz not null default clock_timestamp()
);
create unique index execution_order on execution_events(run_id,revision) where not isolated;
create table execution_receipts (
    node_id uuid not null references execution_nodes,
    operation_id uuid not null,
    run_id uuid not null references execution_runs,
    digest text not null,
    result jsonb not null,
    created_at timestamptz not null default now(),
    primary key (node_id,operation_id)
);
create table execution_outputs (
    run_id uuid not null references execution_runs,
    attachment_id uuid primary key references attachments
);
create index execution_output_run on execution_outputs(run_id);
alter table git_revisions add unique (item_id,id);
alter table candidates add column git_revision_id uuid,
    add foreign key (item_id,git_revision_id) references git_revisions(item_id,id);
create table execution_revocations (
    run_id uuid primary key references execution_runs,
    revoked_at timestamptz not null default clock_timestamp()
);
create table execution_approvals (
    id uuid primary key default uuidv7(),
    run_id uuid not null references execution_runs,
    actor_id uuid not null references accounts,
    bounds jsonb not null check (jsonb_typeof(bounds) = 'object'),
    description text not null,
    fingerprint text not null,
    state text not null default 'pending' check (state in ('pending','approved','denied','consumed')),
    revision integer not null default 1 check (revision > 0),
    decided_by uuid references accounts,
    reason text,
    created_at timestamptz not null default clock_timestamp(),
    decided_at timestamptz,
    consumed_at timestamptz,
    consumption_id uuid unique
);
create index execution_approvals_run on execution_approvals(run_id,id);
create table metering_journal (
    singleton boolean primary key default true check (singleton),
    sequence bigint not null default 0 check (sequence >= 0),
    checksum text not null default repeat('0',64) check (checksum ~ '^[0-9a-f]{64}$'),
    blocked text
);
create table execution_budgets (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    project_id uuid,
    revision integer not null default 1 check (revision > 0),
    limit_micros bigint not null check (limit_micros between 0 and 1000000000000),
    actor_id uuid not null references accounts,
    epoch integer not null check (epoch > 0),
    updated_at timestamptz not null default clock_timestamp(),
    unique nulls not distinct (workspace_id,project_id),
    foreign key (workspace_id,project_id) references projects(workspace_id,id)
);
create table execution_orders (
    id uuid primary key default uuidv7(),
    operation_id uuid not null unique,
    workspace_id uuid not null,
    project_id uuid,
    action_id uuid not null,
    run_id uuid not null,
    epoch integer not null check (epoch > 0),
    auth_generation integer not null check (auth_generation > 0),
    provider_id uuid not null,
    kind text not null check (kind in ('model','tool')),
    actor_id uuid not null,
    fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
    request_digest text not null check (request_digest ~ '^[0-9a-f]{64}$'),
    state text not null check (state in ('reserved','sent','unknown','settled','released')),
    revision integer not null default 1 check (revision > 0),
    reserved_micros bigint not null check (reserved_micros between 0 and 1000000000000),
    actual_micros bigint check (actual_micros between 0 and 1000000000000),
    proof text,
    usage jsonb,
    recovered boolean not null default false,
    dispatched_at timestamptz,
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    check ((state in ('settled','released')) = (actual_micros is not null)),
    check (state <> 'released' or actual_micros = 0)
);
create index execution_orders_workspace on execution_orders(workspace_id,project_id);
create index execution_orders_action on execution_orders(action_id,run_id);
create table execution_recovery (
    epoch integer primary key check (epoch > 1),
    verified boolean not null,
    outcome jsonb not null,
    authority jsonb,
    reviewed_at timestamptz,
    review text
);
create table model_controls (
    workspace_id uuid primary key references workspaces,
    generation integer not null default 1 check (generation > 0),
    enabled boolean not null default false
);
create table model_origins (
    workspace_id uuid not null references workspaces,
    origin text not null,
    kind text not null check (kind in ('public','private','loopback')),
    purpose text not null check (purpose in ('catalog','probe','generation')),
    allow boolean not null,
    plaintext boolean not null,
    primary key(workspace_id,origin,kind,purpose)
);
create table model_providers (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    revision integer not null default 1 check (revision > 0),
    name text not null,
    protocol text not null check (protocol in ('openai','anthropic')),
    base_url text not null,
    enabled boolean not null,
    anonymous boolean not null default false,
    secret jsonb,
    last_refresh timestamptz,
    last_error text,
    unique(workspace_id,id),
    check(not anonymous or secret is null)
);
create table model_catalog (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    provider_id uuid not null,
    revision integer not null default 1 check (revision > 0),
    name text not null,
    display_name text not null,
    enabled boolean not null,
    is_default boolean not null,
    info jsonb not null,
    input_micros_per_million bigint check (input_micros_per_million >= 0),
    output_micros_per_million bigint check (output_micros_per_million >= 0),
    foreign key (workspace_id,provider_id) references model_providers(workspace_id,id),
    unique(provider_id,name),
    check (not is_default or enabled)
);
create unique index model_one_default on model_catalog(workspace_id) where is_default;
create index model_catalog_workspace on model_catalog(workspace_id,provider_id);
create table model_exits (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null references workspaces,
    purpose text check (purpose in ('catalog','probe','generation')),
    provider_id uuid,
    generation integer not null,
    event text not null check (event in ('enabled','disabled','permitted','dispatched','cancelled','refused')),
    operation_id uuid not null,
    code text,
    at timestamptz not null default clock_timestamp()
);
create index model_exits_recent on model_exits(workspace_id,id);
create unique index model_dispatch_once on model_exits(workspace_id,operation_id,event) where event in ('permitted','dispatched');
create table execution_hosts (
    node_id uuid primary key references execution_nodes,
    executor text not null check (executor in ('omp','codex')),
    generation integer not null check (generation > 0)
);

create table delegation_policies (
    workspace_id uuid not null references workspaces,
    project_id uuid,
    item_id uuid,
    revision integer not null check (revision > 0),
    ceiling integer check (ceiling between 0 and 4),
    default_mode integer check (default_mode between 0 and ceiling),
    unique nulls not distinct (workspace_id,project_id,item_id),
    foreign key (workspace_id,project_id) references projects(workspace_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    check (project_id is null or item_id is null),
    check (item_id is not null or ceiling is not null),
    check ((project_id is null) = (default_mode is null))
);

alter table conditions add column policy jsonb not null default '{}' check (jsonb_typeof(policy)='object');
alter table evidence add column delegated_run_id uuid references execution_runs;
alter table handoffs add column delivered_id uuid, add column published_id uuid,
    add foreign key (item_id,delivered_id) references candidates(item_id,id),
    add foreign key (item_id,published_id) references candidates(item_id,id);
create table delivery_revocations (
    agreement_id uuid primary key references agreements,
    revoked_at timestamptz not null default clock_timestamp()
);
create table quality_exceptions (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    agreement_id uuid not null,
    candidate_id uuid not null,
    condition_id uuid not null,
    condition_revision integer not null,
    evidence_id uuid not null unique,
    author_id uuid not null,
    reason text not null,
    follow_up text not null,
    generation integer not null,
    expires_at timestamptz not null,
    created_at timestamptz not null default clock_timestamp(),
    unique (evidence_id,id),
    foreign key (workspace_id,author_id) references members,
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (item_id,agreement_id) references agreements(item_id,id),
    foreign key (agreement_id,candidate_id) references candidates(agreement_id,id),
    foreign key (agreement_id,condition_id,condition_revision) references conditions(agreement_id,id,revision),
    foreign key (candidate_id,condition_id,evidence_id) references evidence(candidate_id,condition_id,id)
);
create index item_exceptions on quality_exceptions(item_id,id);
alter table round_evidence add column exception_id uuid,
    add foreign key (evidence_id,exception_id) references quality_exceptions(evidence_id,id);
create table publication_approvals (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    candidate_id uuid not null,
    round_id uuid not null,
    author_id uuid not null,
    target text not null,
    digest text not null,
    generation integer not null,
    expires_at timestamptz not null,
    created_at timestamptz not null default clock_timestamp(),
    status text not null default 'pending' check (status in ('pending','unknown','success','failed','revoked')),
    unique (workspace_id,id),
    foreign key (workspace_id,author_id) references members,
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (item_id,round_id) references review_rounds(item_id,id),
    foreign key (round_id,candidate_id) references review_rounds(id,candidate_id)
);
create index item_publications on publication_approvals(item_id,id);
create unique index pending_publication on publication_approvals(item_id) where status in ('pending','unknown');
create table publication_receipts (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    approval_id uuid not null,
    author_id uuid not null,
    identifier text not null,
    evidence text not null,
    outcome text not null check (outcome in ('success','failed','unknown')),
    reconciled boolean not null,
    created_at timestamptz not null default clock_timestamp(),
    foreign key (workspace_id,author_id) references members,
    foreign key (workspace_id,approval_id) references publication_approvals(workspace_id,id)
);
create unique index publication_unknown on publication_receipts(approval_id) where outcome='unknown';
create unique index publication_final on publication_receipts(approval_id) where outcome<>'unknown';

create table revision_scopes (
    id uuid primary key default uuidv7(),
    workspace_id uuid not null,
    item_id uuid not null,
    agreement_id uuid not null,
    source_id uuid not null,
    item_revision integer not null check (item_revision > 0),
    author_id uuid not null,
    first_line integer,
    last_line integer,
    reason text not null check (length(reason)>0),
    created_at timestamptz not null default now(),
    check ((first_line is null and last_line is null) or
        (first_line is not null and last_line is not null and first_line >= 1 and last_line between first_line and 100000)),
    unique (item_id,item_revision),
    unique (agreement_id,id),
    foreign key (workspace_id,item_id) references items(workspace_id,id),
    foreign key (workspace_id,author_id) references members,
    foreign key (item_id,agreement_id) references agreements(item_id,id),
    foreign key (agreement_id,source_id) references candidates(agreement_id,id)
);
alter table candidates add column revision_scope_id uuid;
alter table candidates add constraint candidate_revision_scope_ref foreign key (agreement_id,revision_scope_id) references revision_scopes(agreement_id,id);

alter table publication_approvals add column withdrawn_at timestamptz,
    add constraint publication_withdrawn_state check (withdrawn_at is null or status in ('unknown','revoked'));

alter table candidates add column restored_from uuid;
alter table candidates add constraint candidate_restoration_source_ref foreign key (agreement_id,restored_from) references candidates(agreement_id,id);

-- Results can postdate the selected restore point. Keep opaque identities,
-- never post-snapshot member grants, private notes or fabricated authors.
create table recovered_publications (
    approval_id uuid primary key,
    round_id uuid not null,
    receipt_id uuid unique,
    outcome text not null check (outcome in ('unknown','success','failed')),
    recorded_at timestamptz not null,
    check (outcome='unknown' or receipt_id is not null)
);
create index recovered_publication_round on recovered_publications(round_id);

-- A restore point may lack the entire project, item or signed round.
create table publication_holds (
    approval_id uuid primary key references recovered_publications,
    item_id uuid not null,
    project_id uuid,
    private boolean not null
);
create index publication_hold_item on publication_holds(item_id);

-- A verified local archive and an independently read-back replica have
-- different failure domains. Never attribute a past replica to a new target.
create table backup_destinations (
    backup_id uuid primary key references backups,
    target text not null check (target in ('mount','s3','invalid')),
    destination text not null check (length(destination)=64)
);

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
