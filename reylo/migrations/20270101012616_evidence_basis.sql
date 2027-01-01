alter table evidence add column dependency_snapshot jsonb default '[]' not null;
alter table evidence add constraint evidence_dependency_snapshot_check check (jsonb_typeof(dependency_snapshot) = 'array') not valid;
