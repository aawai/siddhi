alter table git_revisions add constraint git_revisions_item_id_id_key unique using index git_revisions_item_id_id_key;
alter table candidates add constraint candidates_item_id_git_revision_id_fkey foreign key (item_id, git_revision_id) references git_revisions(item_id, id) not valid;
