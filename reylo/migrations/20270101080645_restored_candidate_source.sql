alter table candidates add column restored_from uuid;
alter table candidates add constraint candidate_restoration_source_ref foreign key (agreement_id, restored_from) references candidates(agreement_id, id) not valid;
