create table publication_holds (
  approval_id uuid not null,
  item_id uuid not null,
  project_id uuid,
  private boolean not null,
  constraint publication_holds_pkey primary key (approval_id)
);
alter table publication_holds add constraint publication_holds_approval_id_fkey foreign key (approval_id) references recovered_publications(approval_id);
create index publication_hold_item on publication_holds(item_id);
