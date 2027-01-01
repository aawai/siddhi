create table backup_destinations (
  backup_id uuid not null,
  target text not null,
  destination text not null,
  constraint backup_destinations_destination_check check (length(destination) = 64),
  constraint backup_destinations_target_check check (target in ('mount', 's3', 'invalid')),
  constraint backup_destinations_pkey primary key (backup_id)
);
alter table backup_destinations add constraint backup_destinations_backup_id_fkey foreign key (backup_id) references backups(id);
