create table document_write_fences (
  workspace_id uuid not null,
  actor_id uuid not null,
  command text not null,
  operation_id uuid not null,
  generation integer not null,
  target_id uuid,
  digest text,
  retry_token uuid,
  constraint document_write_fences_check check (command <> 'document.save' or target_id is not null),
  constraint document_write_fences_check1 check ((digest is null) = (retry_token is null)),
  constraint document_write_fences_command_check check (command in ('document.create', 'document.save')),
  constraint document_write_fences_generation_check check (generation > 0),
  constraint document_write_fences_pkey primary key (workspace_id, actor_id, command, operation_id)
);
alter table document_write_fences add constraint document_write_fences_workspace_id_actor_id_fkey foreign key (workspace_id, actor_id) references members(workspace_id, user_id);
