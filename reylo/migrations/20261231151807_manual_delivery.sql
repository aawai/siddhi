create table item_source_history (
  workspace_id uuid not null,
  item_id uuid not null,
  item_revision integer not null,
  anchor_id uuid not null,
  constraint item_source_history_item_revision_check check (item_revision >= 1),
  constraint item_source_history_pkey primary key (item_id, item_revision)
);
alter table candidates add column implementations jsonb default '[]' not null;
alter table decisions add column anchor_id uuid;
alter table candidates add constraint candidates_implementations_check check (jsonb_typeof(implementations) = 'array') not valid;
alter table decisions add constraint decisions_workspace_id_anchor_id_fkey foreign key (workspace_id, anchor_id) references anchors(workspace_id, id) not valid;
alter table item_source_history add constraint item_source_history_workspace_id_anchor_id_fkey foreign key (workspace_id, anchor_id) references anchors(workspace_id, id);
alter table item_source_history add constraint item_source_history_workspace_id_item_id_fkey foreign key (workspace_id, item_id) references items(workspace_id, id);
