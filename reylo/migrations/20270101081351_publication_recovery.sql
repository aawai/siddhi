create table recovered_publications (
  approval_id uuid not null,
  round_id uuid not null,
  receipt_id uuid,
  outcome text not null,
  recorded_at timestamp with time zone not null,
  constraint recovered_publications_check check (outcome = 'unknown' or receipt_id is not null),
  constraint recovered_publications_outcome_check check (outcome in ('unknown', 'success', 'failed')),
  constraint recovered_publications_pkey primary key (approval_id),
  constraint recovered_publications_receipt_id_key unique (receipt_id)
);
create index recovered_publication_round on recovered_publications(round_id);
