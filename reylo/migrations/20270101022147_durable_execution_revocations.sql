create table execution_revocations (
  run_id uuid not null,
  revoked_at timestamp with time zone default clock_timestamp() not null,
  constraint execution_revocations_pkey primary key (run_id)
);
alter table execution_revocations add constraint execution_revocations_run_id_fkey foreign key (run_id) references execution_runs(id);
